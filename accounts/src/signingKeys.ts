import { randomUUID } from "node:crypto";
import {
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JWK,
  type KeyObject,
} from "jose";
import {
  INTERNAL_TOKEN_AUDIENCE,
  INTERNAL_TOKEN_ISSUER,
  INTERNAL_TOKEN_TTL_SECONDS,
  log,
  type InternalKey,
  type InternalKeySource,
} from "@samu/server-kit";

const DAY_MS = 86_400_000;
/** A new key is made when the newest is this old (docs/phase4-api.md §3.3). */
export const ROTATE_AFTER_MS = 7 * DAY_MS;
/** Each key verifies for this long from its creation. */
export const KEY_VALIDITY_MS = 9 * DAY_MS;

/** Where the public halves of signing keys are kept, so keys from before a restart still verify. */
export interface SigningKeyStore {
  insertSigningKey(key: InternalKey): Promise<void>;
  /** Keys whose window includes `at`. */
  listSigningKeys(at: Date): Promise<InternalKey[]>;
}

interface CurrentKey {
  kid: string;
  privateKey: CryptoKey | KeyObject;
  createdAt: number;
}

export interface SigningKeyOptions {
  /** Injected for tests; defaults to the system clock. */
  now?: () => number;
  /** Injected for tests; defaults to Ed25519 generation. */
  generate?: () => Promise<{
    privateKey: CryptoKey | KeyObject;
    publicJwk: JWK;
  }>;
}

async function generateEd25519(): Promise<{
  privateKey: CryptoKey | KeyObject;
  publicJwk: JWK;
}> {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
    extractable: true,
  });
  return { privateKey, publicJwk: await exportJWK(publicKey) };
}

/**
 * The internal token's signer and key registry (docs/phase4-api.md §3.3). Only this service holds private keys:
 * they live in memory, so a restart makes a new one. The public half of each key goes to `SigningKeyStore`, which
 * is what the MCP service and accounts' own verifier read. A key is created on first use and again once the
 * newest is 7 days old, and verifies for 9 days from creation, so rotation never invalidates tokens in flight.
 */
export class SigningKeyService implements InternalKeySource {
  private current: CurrentKey | undefined;
  private creating: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly generate: NonNullable<SigningKeyOptions["generate"]>;

  constructor(
    private readonly store: SigningKeyStore,
    options: SigningKeyOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.generate = options.generate ?? generateEd25519;
  }

  /**
   * Makes a key if none exists yet or the newest is due for rotation. Run at startup and hourly; signing also
   * calls it, so a database that was down at startup only delays the first token.
   * @throws Error when the new public key can't be stored. Nothing is signed with a key that isn't stored.
   */
  async ensureFresh(): Promise<void> {
    if (this.current && this.now() - this.current.createdAt < ROTATE_AFTER_MS)
      return;
    this.creating ??= this.create().finally(() => {
      this.creating = undefined;
    });
    await this.creating;
  }

  private async create(): Promise<void> {
    const createdAt = this.now();
    const { privateKey, publicJwk } = await this.generate();
    const kid = randomUUID();
    await this.store.insertSigningKey({
      kid,
      jwk: { ...publicJwk, kid, alg: "EdDSA", use: "sig" },
      notBefore: new Date(createdAt),
      expiresAt: new Date(createdAt + KEY_VALIDITY_MS),
    });
    this.current = { kid, privateKey, createdAt };
    log("signing_key_created", { kid });
  }

  /** Mints a token for the verified user subject with the newest key; returns it with its `exp` as a Date. */
  async sign(subject: string): Promise<{ token: string; expiresAt: Date }> {
    await this.ensureFresh();
    const current = this.current as CurrentKey;
    const iat = Math.floor(this.now() / 1000);
    const exp = iat + INTERNAL_TOKEN_TTL_SECONDS;
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "EdDSA", kid: current.kid })
      .setIssuer(INTERNAL_TOKEN_ISSUER)
      .setAudience(INTERNAL_TOKEN_AUDIENCE)
      .setSubject(subject)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .setJti(randomUUID())
      .sign(current.privateKey);
    return { token, expiresAt: new Date(exp * 1000) };
  }

  /** Public keys whose window includes now, for `GET /internal/signing-keys`. */
  publicKeys(): Promise<InternalKey[]> {
    return this.store.listSigningKeys(new Date(this.now()));
  }

  async find(kid: string): Promise<InternalKey | undefined> {
    return (await this.publicKeys()).find((key) => key.kid === kid);
  }
}
