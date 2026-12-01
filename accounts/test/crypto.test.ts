import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { KeyRing, type Binding } from "../src/crypto.js";

const key = (fill: number, version: number) => ({
  version,
  key: Buffer.alloc(32, fill),
});
const binding: Binding = {
  table: "ApiKeyCredentials",
  principalId: "11111111-1111-4111-8111-111111111111",
  connectorId: "brave",
};
const secret = Buffer.from('{"apiKey":"test-secret"}');

describe("KeyRing", () => {
  test("round-trips and stores the key version", () => {
    const ring = new KeyRing(key(1, 3));
    const sealed = ring.encrypt(secret, binding);
    assert.equal(sealed.keyVersion, 3);
    assert.equal(sealed.nonce.length, 12);
    assert.equal(sealed.ciphertext.length, secret.length + 16);
    assert.deepEqual(ring.decrypt(sealed, binding), secret);
  });

  test("uses a fresh nonce each time", () => {
    const ring = new KeyRing(key(1, 1));
    const a = ring.encrypt(secret, binding);
    const b = ring.encrypt(secret, binding);
    assert.notDeepEqual(a.nonce, b.nonce);
    assert.notDeepEqual(a.ciphertext, b.ciphertext);
  });

  test("a binding without a connector (no connector) round-trips", () => {
    const ring = new KeyRing(key(1, 1));
    const bare: Binding = { table: "VirtualKeys", principalId: "p" };
    assert.deepEqual(ring.decrypt(ring.encrypt(secret, bare), bare), secret);
  });

  test("fails for a different table, principal or connector", () => {
    const ring = new KeyRing(key(1, 1));
    const sealed = ring.encrypt(secret, binding);
    for (const other of [
      { ...binding, table: "OAuthConnections" },
      { ...binding, principalId: "22222222-2222-4222-8222-222222222222" },
      { ...binding, connectorId: "plex" },
      { ...binding, connectorId: undefined },
    ])
      assert.throws(() => ring.decrypt(sealed, other));
  });

  test("fails for a tampered ciphertext, tag or nonce", () => {
    const ring = new KeyRing(key(1, 1));
    const sealed = ring.encrypt(secret, binding);
    const flip = (b: Buffer, i: number) => {
      const copy = Buffer.from(b);
      copy[i] = (copy[i] ?? 0) ^ 1;
      return copy;
    };
    assert.throws(() =>
      ring.decrypt(
        { ...sealed, ciphertext: flip(sealed.ciphertext, 0) },
        binding,
      ),
    );
    assert.throws(() =>
      ring.decrypt(
        {
          ...sealed,
          ciphertext: flip(sealed.ciphertext, sealed.ciphertext.length - 1),
        },
        binding,
      ),
    );
    assert.throws(() =>
      ring.decrypt({ ...sealed, nonce: flip(sealed.nonce, 0) }, binding),
    );
    assert.throws(() =>
      ring.decrypt({ ...sealed, ciphertext: Buffer.alloc(3) }, binding),
    );
  });

  test("fails for an unknown key version, and for the wrong key under a known one", () => {
    const sealed = new KeyRing(key(1, 1)).encrypt(secret, binding);
    assert.throws(
      () => new KeyRing(key(1, 2)).decrypt(sealed, binding),
      /unknown key version 1/,
    );
    assert.throws(() => new KeyRing(key(9, 1)).decrypt(sealed, binding));
  });

  test("decrypts rows sealed under the previous key, and seals new ones under the current", () => {
    const old = new KeyRing(key(1, 1)).encrypt(secret, binding);
    const ring = new KeyRing(key(2, 2), key(1, 1));
    assert.deepEqual(ring.decrypt(old, binding), secret);
    assert.equal(ring.encrypt(secret, binding).keyVersion, 2);
    assert.equal(ring.currentVersion, 2);
  });

  test("reencrypt moves a value from the previous key to the current one, keeping the binding", () => {
    const old = new KeyRing(key(1, 1));
    const sealed = old.encrypt(secret, binding);
    const ring = new KeyRing(key(2, 2), key(1, 1));
    const moved = ring.reencrypt(sealed, binding);
    assert.equal(moved.keyVersion, 2);
    assert.notDeepEqual(moved.nonce, sealed.nonce);
    assert.deepEqual(ring.decrypt(moved, binding), secret);
    // Without the previous key the new ciphertext still opens: nothing depends on it any more.
    assert.deepEqual(new KeyRing(key(2, 2)).decrypt(moved, binding), secret);
    assert.throws(() =>
      ring.reencrypt(sealed, { ...binding, connectorId: "plex" }),
    );
  });
});
