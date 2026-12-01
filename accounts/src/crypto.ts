import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { MasterKey } from "./config.js";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** What is stored for one encrypted value (columns `Ciphertext`, `Nonce`, `KeyVersion`). */
export interface Sealed {
  /** AES-256-GCM output with the 16-byte authentication tag appended: `<encrypted bytes><tag>`. */
  ciphertext: Buffer;
  /** Random 96-bit nonce, unique per encryption. */
  nonce: Buffer;
  /** Version of the master key that sealed it. */
  keyVersion: number;
}

/** Identifies the row a ciphertext belongs to; bound into the GCM tag so it can't be moved to another row. */
export interface Binding {
  /** Table name as written in the schema, e.g. `ApiKeyCredentials`. */
  table: string;
  principalId: string;
  /** Empty for rows that have no connector (the virtual key). */
  connectorId?: string;
}

/** Master keys by version. Encrypts with the current one; decrypts with whichever version a row names. */
export class KeyRing {
  private readonly keys = new Map<number, Buffer>();

  constructor(
    private readonly current: MasterKey,
    previous?: MasterKey,
  ) {
    for (const k of [previous, current]) if (k) this.keys.set(k.version, k.key);
  }

  get currentVersion(): number {
    return this.current.version;
  }

  /** Encrypts `plaintext` for the row named by `binding`, using the current key and a fresh random nonce. */
  encrypt(plaintext: Buffer, binding: Binding): Sealed {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.current.key, nonce);
    cipher.setAAD(aad(binding));
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return { ciphertext, nonce, keyVersion: this.current.version };
  }

  /**
   * Re-encrypts a stored value under the current key, for master key rotation. Values already on the current
   * key are re-encrypted too (with a fresh nonce), so callers choose which rows to pass.
   * @throws Error as `decrypt` does.
   */
  reencrypt(sealed: Sealed, binding: Binding): Sealed {
    return this.encrypt(this.decrypt(sealed, binding), binding);
  }

  /**
   * Decrypts a stored value with the key version it was sealed under.
   * @throws Error if the key version is unknown, or the binding, nonce or ciphertext don't match what was sealed.
   */
  decrypt(sealed: Sealed, binding: Binding): Buffer {
    const key = this.keys.get(sealed.keyVersion);
    if (!key) throw new Error(`unknown key version ${sealed.keyVersion}`);
    if (sealed.ciphertext.length < TAG_BYTES)
      throw new Error("ciphertext too short");
    const tagStart = sealed.ciphertext.length - TAG_BYTES;
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.nonce);
    decipher.setAAD(aad(binding));
    decipher.setAuthTag(sealed.ciphertext.subarray(tagStart));
    return Buffer.concat([
      decipher.update(sealed.ciphertext.subarray(0, tagStart)),
      decipher.final(),
    ]);
  }
}

function aad(binding: Binding): Buffer {
  return Buffer.from(
    `${binding.table}|${binding.principalId}|${binding.connectorId ?? ""}`,
    "utf8",
  );
}
