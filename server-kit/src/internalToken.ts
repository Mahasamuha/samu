import {
  decodeProtectedHeader,
  errors,
  importJWK,
  jwtVerify,
  type JWK,
  type JWTPayload,
} from "jose";
import {
  accountsUnavailable,
  requestAccounts,
  type AccountsRequestOptions,
} from "./accounts.js";
import { HttpError } from "./errors.js";
import { log } from "./log.js";
import type { Identity } from "./verifier.js";

/** Claims of the token accounts mints for the MCP service (docs/phase4-api.md §3.3). */
export const INTERNAL_TOKEN_ISSUER = "samu-accounts";
export const INTERNAL_TOKEN_AUDIENCE = "samu-internal";
export const INTERNAL_TOKEN_TTL_SECONDS = 60;

const CLOCK_TOLERANCE_SECONDS = 30;

/** The public half of an internal signing key and the window in which tokens signed with it are accepted. */
export interface InternalKey {
  kid: string;
  /** Ed25519 public key (`kty: OKP`, `crv: Ed25519`, `x`). */
  jwk: JWK;
  notBefore: Date;
  expiresAt: Date;
}

/** Where a verifier gets keys from: accounts' own store, or accounts' signing-keys route for the MCP service. */
export interface InternalKeySource {
  /** The key with this id, or undefined when it is unknown. Throws HttpError when the source can't answer. */
  find(kid: string): Promise<InternalKey | undefined>;
}

/**
 * Verifies the short-lived internal tokens accounts mints (docs/phase4-api.md §3.3). Requires a known `kid`,
 * `alg` EdDSA only, the current time inside that key's window, exact `iss` and `aud`, and a token `exp` no later
 * than the key's expiry, with 30 s of clock tolerance as for user tokens. Verification only: signing stays in the
 * accounts service, the only holder of private keys.
 */
export class InternalTokenVerifier {
  constructor(
    private readonly keys: InternalKeySource,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * @throws HttpError 401 for a missing or invalid token; whatever the key source throws (503 for MCP when
   *   accounts is unreachable) otherwise.
   */
  async verify(authorization: string | undefined): Promise<Identity> {
    const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
    if (!token)
      throw new HttpError(401, "Missing bearer token", {
        "www-authenticate": "Bearer",
      });

    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      throw invalidToken();
    }
    if (header.alg !== "EdDSA" || typeof header.kid !== "string")
      throw invalidToken();

    const key = await this.keys.find(header.kid);
    if (!key) throw invalidToken();
    const nowMs = this.now();
    const toleranceMs = CLOCK_TOLERANCE_SECONDS * 1000;
    if (
      nowMs + toleranceMs < key.notBefore.getTime() ||
      nowMs - toleranceMs > key.expiresAt.getTime()
    )
      throw invalidToken();

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, await importJWK(key.jwk, "EdDSA"), {
        issuer: INTERNAL_TOKEN_ISSUER,
        algorithms: ["EdDSA"],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        currentDate: new Date(nowMs),
        requiredClaims: ["exp", "sub"],
      }));
    } catch (e) {
      if (e instanceof errors.JOSEError || e instanceof TypeError)
        throw invalidToken();
      throw e;
    }

    // `audience` is not passed to jwtVerify: it accepts an array that merely contains the value.
    if (payload.aud !== INTERNAL_TOKEN_AUDIENCE) throw invalidToken();
    if ((payload.exp as number) * 1000 > key.expiresAt.getTime())
      throw invalidToken();
    return { subject: payload.sub as string };
  }
}

function invalidToken(): HttpError {
  return new HttpError(401, "Invalid token", {
    "www-authenticate": 'Bearer error="invalid_token"',
  });
}

export interface RemoteKeySourceOptions extends AccountsRequestOptions {
  /** Base URL of the accounts service; the keys come from its `GET /internal/signing-keys`. */
  baseUrl: string;
  /** The MCP service token. */
  serviceToken: string;
  now?: () => number;
  /** How long a fetched key set is trusted before the next lookup refetches it. Default 5 minutes. */
  cacheMs?: number;
  /** Minimum time between refetches forced by an unknown `kid`, so garbage tokens can't make a fetch per request. Default 10 s. */
  refetchCooldownMs?: number;
  /** Called with every status accounts answers to a fetch, before it is interpreted. Must not throw. */
  onStatus?: (status: number) => void;
}

/**
 * Internal signing keys fetched from accounts and cached: a lookup refetches when the cache is older than
 * `cacheMs`, and once more (rate-limited) when the `kid` is unknown, which is how a freshly rotated key is picked up.
 * If a refetch fails, keys already held keep answering; with none held, the lookup fails with 503
 * `accounts_unavailable`.
 */
export class RemoteKeySource implements InternalKeySource {
  private keys = new Map<string, InternalKey>();
  private fetchedAt: number | undefined;
  private inFlight: Promise<void> | undefined;
  private readonly now: () => number;
  private readonly cacheMs: number;
  private readonly cooldownMs: number;
  /** Statuses already logged, so a failing accounts logs each distinct status once, not on every retry. */
  private readonly loggedStatuses = new Set<number>();

  constructor(private readonly options: RemoteKeySourceOptions) {
    this.now = options.now ?? Date.now;
    this.cacheMs = options.cacheMs ?? 5 * 60_000;
    this.cooldownMs = options.refetchCooldownMs ?? 10_000;
  }

  async find(kid: string): Promise<InternalKey | undefined> {
    const age =
      this.fetchedAt === undefined ? Infinity : this.now() - this.fetchedAt;
    const known = this.keys.get(kid);
    if (known && age < this.cacheMs) return known;
    // Stale cache, or an unknown kid after the cooldown.
    if (age >= this.cacheMs || age >= this.cooldownMs) await this.refresh();
    return this.keys.get(kid);
  }

  private refresh(): Promise<void> {
    this.inFlight ??= this.load().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async load(): Promise<void> {
    try {
      const response = await requestAccounts(
        this.options,
        "GET",
        "/internal/signing-keys",
      );
      this.options.onStatus?.(response.status);
      if (!response.ok) {
        await response.body?.cancel();
        if (!this.loggedStatuses.has(response.status)) {
          this.loggedStatuses.add(response.status);
          log("accounts_rejected_signing_keys", { status: response.status });
        }
        throw new Error(`status ${response.status}`);
      }
      this.keys = parseKeys(await response.json());
      this.fetchedAt = this.now();
    } catch {
      if (this.keys.size === 0) throw accountsUnavailable();
      // Keys already held keep answering; the next retry is one cooldown away rather than on every request.
      this.fetchedAt = this.now() - this.cacheMs + this.cooldownMs;
    }
  }
}

function parseKeys(body: unknown): Map<string, InternalKey> {
  const list = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(list)) throw new Error("no keys");
  const keys = new Map<string, InternalKey>();
  for (const entry of list as Array<Record<string, unknown>>) {
    const { notBefore, expiresAt, ...jwk } = entry;
    const from = new Date(String(notBefore));
    const to = new Date(String(expiresAt));
    if (
      typeof jwk.kid !== "string" ||
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime())
    )
      throw new Error("bad key");
    keys.set(jwk.kid, {
      kid: jwk.kid,
      jwk,
      notBefore: from,
      expiresAt: to,
    });
  }
  return keys;
}
