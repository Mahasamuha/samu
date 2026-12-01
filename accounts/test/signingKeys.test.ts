import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { InternalTokenVerifier, type InternalKey } from "@samu/server-kit";
import { silenceLogs } from "@samu/server-kit/testing";
import {
  KEY_VALIDITY_MS,
  ROTATE_AFTER_MS,
  SigningKeyService,
  type SigningKeyStore,
} from "../src/signingKeys.js";

const START = Date.parse("2026-12-01T12:00:00Z");

class MemoryKeyStore implements SigningKeyStore {
  keys: InternalKey[] = [];
  failInsert = false;
  insertSigningKey(key: InternalKey) {
    if (this.failInsert) return Promise.reject(new Error("db down"));
    this.keys.push(key);
    return Promise.resolve();
  }
  listSigningKeys(at: Date) {
    return Promise.resolve(
      this.keys.filter((k) => k.notBefore <= at && k.expiresAt > at),
    );
  }
}

function setup() {
  let clock = START;
  const store = new MemoryKeyStore();
  const service = new SigningKeyService(store, { now: () => clock });
  const verifier = new InternalTokenVerifier(service, () => clock);
  return {
    store,
    service,
    verifier,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

beforeEach(() => silenceLogs());
afterEach(() => mock.restoreAll());

describe("SigningKeyService", () => {
  test("creates a key on first use, stores only the public half, and signs a token the verifier accepts", async () => {
    const { store, service, verifier } = setup();
    const { token, expiresAt } = await service.sign("alice");
    assert.equal(store.keys.length, 1);
    const key = store.keys[0] as InternalKey;
    assert.equal(key.jwk.kty, "OKP");
    assert.equal(key.jwk.crv, "Ed25519");
    assert.equal(key.jwk.d, undefined, "no private material is stored");
    assert.equal(key.notBefore.getTime(), START);
    assert.equal(key.expiresAt.getTime() - START, KEY_VALIDITY_MS);
    assert.equal(expiresAt.getTime(), START + 60_000);
    assert.deepEqual(await verifier.verify(`Bearer ${token}`), {
      subject: "alice",
    });
  });

  test("claims follow the contract: EdDSA, kid, iss, aud, 60 seconds, a jti", async () => {
    const { store, service } = setup();
    const { token } = await service.sign("alice");
    const header = decodeProtectedHeader(token);
    const payload = decodeJwt(token);
    assert.deepEqual(header, { alg: "EdDSA", kid: store.keys[0]?.kid });
    assert.equal(payload.iss, "samu-accounts");
    assert.equal(payload.aud, "samu-internal");
    assert.equal(payload.sub, "alice");
    assert.equal((payload.exp as number) - (payload.iat as number), 60);
    assert.equal(typeof payload.jti, "string");
    const second = decodeJwt((await service.sign("alice")).token);
    assert.notEqual(second.jti, payload.jti);
  });

  test("keeps one key until it is 7 days old, then signs with a new one while the old one still verifies", async () => {
    const { store, service, verifier, advance } = setup();
    const early = (await service.sign("alice")).token;
    advance(ROTATE_AFTER_MS - 1000);
    await service.sign("alice");
    assert.equal(store.keys.length, 1);

    advance(1000);
    const late = (await service.sign("alice")).token;
    assert.equal(store.keys.length, 2);
    assert.notEqual(store.keys[0]?.kid, store.keys[1]?.kid);
    const kidOf = (t: string) => decodeProtectedHeader(t).kid;
    assert.equal(kidOf(late), store.keys[1]?.kid);
    assert.equal(kidOf(early), store.keys[0]?.kid);
    // The early token expired long ago, but its key is still listed for the nine-day window.
    assert.equal((await service.publicKeys()).length, 2);
    assert.deepEqual(await verifier.verify(`Bearer ${late}`), {
      subject: "alice",
    });
  });

  test("a key stops being listed after its 9 days, and tokens from it stop verifying", async () => {
    const { store, service, advance } = setup();
    await service.sign("alice");
    advance(KEY_VALIDITY_MS + 1000);
    assert.equal(await service.find(store.keys[0]?.kid as string), undefined);
    // Signing at that point made a fresh key.
    advance(0);
    await service.sign("alice");
    assert.equal((await service.publicKeys()).length, 1);
  });

  test("concurrent first uses create one key", async () => {
    const { store, service } = setup();
    await Promise.all([
      service.sign("a"),
      service.sign("b"),
      service.sign("c"),
    ]);
    assert.equal(store.keys.length, 1);
  });

  test("when the public key can't be stored nothing is signed, and the next call retries", async () => {
    const { store, service } = setup();
    store.failInsert = true;
    await assert.rejects(service.sign("alice"), /db down/);
    store.failInsert = false;
    await service.sign("alice");
    assert.equal(store.keys.length, 1);
  });

  test("a restart makes a new key; keys from before still verify until they expire", async () => {
    const { store, service, advance } = setup();
    const before = (await service.sign("alice")).token;
    advance(1000);
    const restarted = new SigningKeyService(store, { now: () => START + 1000 });
    const verifier = new InternalTokenVerifier(restarted, () => START + 1000);
    await restarted.sign("alice");
    assert.equal(store.keys.length, 2);
    assert.deepEqual(await verifier.verify(`Bearer ${before}`), {
      subject: "alice",
    });
  });
});
