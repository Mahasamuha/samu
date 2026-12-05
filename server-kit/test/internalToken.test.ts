import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { SignJWT } from "jose";
import { SERVICE_TOKEN_HEADER } from "../src/accounts.js";
import { HttpError } from "../src/errors.js";
import {
  InternalTokenVerifier,
  RemoteKeySource,
  type InternalKey,
  type InternalKeySource,
} from "../src/internalToken.js";
import {
  captureLogs,
  makeKey,
  signInternalToken,
  type TestKey,
} from "../src/testing/index.js";

afterEach(() => mock.restoreAll());

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY = 86_400_000;
const nowSeconds = Math.floor(NOW / 1000);

function keyFor(
  key: TestKey,
  window: Partial<Pick<InternalKey, "notBefore" | "expiresAt">> = {},
): InternalKey {
  return {
    kid: key.kid,
    jwk: key.jwk,
    notBefore: new Date(NOW - DAY),
    expiresAt: new Date(NOW + 8 * DAY),
    ...window,
  };
}

function sourceOf(...keys: InternalKey[]): InternalKeySource {
  return { find: (kid) => Promise.resolve(keys.find((k) => k.kid === kid)) };
}

async function rejection(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof HttpError, `expected HttpError, got ${String(e)}`);
    return e;
  }
  assert.fail("expected the call to be rejected");
}

describe("InternalTokenVerifier", () => {
  async function setup(window: Partial<InternalKey> = {}) {
    const key = await makeKey("k1", "EdDSA");
    const verifier = new InternalTokenVerifier(
      sourceOf(keyFor(key, window)),
      () => NOW,
    );
    return { key, verifier };
  }
  const bearer = (token: string) => `Bearer ${token}`;

  test("accepts a token from a known key and returns its subject", async () => {
    const { key, verifier } = await setup();
    const token = await signInternalToken(key, {
      sub: "alice",
      iat: nowSeconds,
    });
    assert.deepEqual(await verifier.verify(bearer(token)), {
      subject: "alice",
    });
  });

  test("rejects a missing header with a challenge", async () => {
    const { verifier } = await setup();
    const e = await rejection(verifier.verify(undefined));
    assert.equal(e.status, 401);
    assert.equal(e.headers["www-authenticate"], "Bearer");
  });

  test("rejects garbage, an unknown kid, and a different key under a known kid", async () => {
    const { key, verifier } = await setup();
    for (const token of [
      "not-a-jwt",
      await signInternalToken(await makeKey("other", "EdDSA")),
      await signInternalToken(await makeKey(key.kid, "EdDSA")),
    ])
      assert.equal(
        (await rejection(verifier.verify(bearer(token)))).status,
        401,
      );
  });

  test("rejects other algorithms, even with a known kid", async () => {
    const { key, verifier } = await setup();
    const rsa = await makeKey(key.kid, "RS256");
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256", kid: key.kid })
      .setIssuer("samu-accounts")
      .setAudience("samu-internal")
      .setSubject("u")
      .setExpirationTime(nowSeconds + 60)
      .sign(rsa.privateKey);
    assert.equal((await rejection(verifier.verify(bearer(token)))).status, 401);
  });

  test("rejects the wrong issuer, the wrong audience and an audience array", async () => {
    const { key, verifier } = await setup();
    for (const options of [
      { iss: "someone-else" },
      { aud: "samu-test-audience" },
      { aud: ["samu-internal"] },
    ])
      assert.equal(
        (
          await rejection(
            verifier.verify(
              bearer(
                await signInternalToken(key, { ...options, iat: nowSeconds }),
              ),
            ),
          )
        ).status,
        401,
      );
  });

  test("rejects an expired token but allows 30 seconds of skew", async () => {
    const { key, verifier } = await setup();
    const expired = await signInternalToken(key, {
      iat: nowSeconds - 200,
      exp: nowSeconds - 100,
    });
    assert.equal(
      (await rejection(verifier.verify(bearer(expired)))).status,
      401,
    );
    const skewed = await signInternalToken(key, {
      iat: nowSeconds - 100,
      exp: nowSeconds - 10,
    });
    assert.equal((await verifier.verify(bearer(skewed))).subject, "user-1");
  });

  test("rejects a token when now is outside the key's window", async () => {
    const before = await setup({ notBefore: new Date(NOW + 5 * 60_000) });
    const token = await signInternalToken(before.key, { iat: nowSeconds });
    assert.equal(
      (await rejection(before.verifier.verify(bearer(token)))).status,
      401,
    );
    const after = await setup({ expiresAt: new Date(NOW - 5 * 60_000) });
    const token2 = await signInternalToken(after.key, { iat: nowSeconds });
    assert.equal(
      (await rejection(after.verifier.verify(bearer(token2)))).status,
      401,
    );
  });

  test("rejects a token that outlives its key", async () => {
    const { key, verifier } = await setup({
      expiresAt: new Date(NOW + 20_000),
    });
    const token = await signInternalToken(key, {
      iat: nowSeconds,
      exp: nowSeconds + 60,
    });
    assert.equal((await rejection(verifier.verify(bearer(token)))).status, 401);
  });

  test("passes a key source failure through", async () => {
    const verifier = new InternalTokenVerifier({
      find: () =>
        Promise.reject(new HttpError(503, "down", {}, "accounts_unavailable")),
    });
    const key = await makeKey("k1", "EdDSA");
    const e = await rejection(
      verifier.verify(bearer(await signInternalToken(key))),
    );
    assert.equal(e.reason, "accounts_unavailable");
  });
});

describe("RemoteKeySource", () => {
  function setup(responses: Array<() => Response | Error>) {
    let clock = NOW;
    const calls: Array<{ url: string; headers: unknown }> = [];
    const fetchFn = ((url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers });
      const next = responses[Math.min(calls.length, responses.length) - 1]!();
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve(next);
    }) as unknown as typeof fetch;
    const source = new RemoteKeySource({
      baseUrl: "http://accounts.invalid",
      serviceToken: "t",
      fetchFn,
      now: () => clock,
    });
    return {
      source,
      calls,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }
  const entry = (key: TestKey) => ({
    ...key.jwk,
    notBefore: new Date(NOW - DAY).toISOString(),
    expiresAt: new Date(NOW + 8 * DAY).toISOString(),
  });
  const reply = (...keys: TestKey[]) =>
    new Response(JSON.stringify({ keys: keys.map(entry) }));

  test("fetches once, sends the headers, and caches for five minutes", async () => {
    const key = await makeKey("k1", "EdDSA");
    const { source, calls, advance } = setup([() => reply(key)]);
    assert.equal((await source.find("k1"))?.kid, "k1");
    assert.equal((await source.find("k1"))?.kid, "k1");
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]?.url,
      "http://accounts.invalid/internal/signing-keys",
    );
    assert.deepEqual(calls[0]?.headers, { [SERVICE_TOKEN_HEADER]: "t" });
    advance(5 * 60_000 + 1);
    await source.find("k1");
    assert.equal(calls.length, 2);
  });

  test("refetches once on an unknown kid, but not again within the cooldown", async () => {
    const k1 = await makeKey("k1", "EdDSA");
    const k2 = await makeKey("k2", "EdDSA");
    const { source, calls, advance } = setup([
      () => reply(k1),
      () => reply(k1, k2),
    ]);
    await source.find("k1");
    assert.equal(await source.find("nope"), undefined);
    assert.equal(calls.length, 1);
    advance(11_000);
    assert.equal((await source.find("k2"))?.kid, "k2");
    assert.equal(calls.length, 2);
    assert.equal(await source.find("nope"), undefined);
    assert.equal(calls.length, 2);
  });

  test("logs a rejected status once per distinct status, and reports every status to onStatus", async () => {
    const logs = captureLogs();
    const statuses: number[] = [];
    const source = new RemoteKeySource({
      baseUrl: "http://accounts.invalid",
      serviceToken: "t",
      fetchFn: () =>
        Promise.resolve(
          new Response("no", { status: statuses.length < 3 ? 404 : 500 }),
        ),
      onStatus: (status) => statuses.push(status),
      refetchCooldownMs: 0,
      cacheMs: 0,
    });
    for (let i = 0; i < 4; i++) await rejection(source.find("k1"));
    assert.deepEqual(statuses, [404, 404, 404, 500]);
    const rejected = logs
      .map((line) => JSON.parse(line) as { event: string; status: number })
      .filter((entry) => entry.event === "accounts_rejected_signing_keys");
    assert.deepEqual(
      rejected.map((entry) => entry.status),
      [404, 500],
    );
  });

  test("with nothing cached, a failed fetch is 503 accounts_unavailable", async () => {
    const { source } = setup([() => new Response("no", { status: 500 })]);
    const e = await rejection(source.find("k1"));
    assert.equal(e.status, 503);
    assert.equal(e.reason, "accounts_unavailable");
  });

  test("keeps answering from held keys when a refetch fails", async () => {
    const key = await makeKey("k1", "EdDSA");
    const { source, advance } = setup([
      () => reply(key),
      () => new Error("down"),
    ]);
    await source.find("k1");
    advance(6 * 60_000);
    assert.equal((await source.find("k1"))?.kid, "k1");
  });

  test("a malformed key set counts as a failure", async () => {
    const { source } = setup([() => new Response('{"keys":[{"x":1}]}')]);
    assert.equal((await rejection(source.find("k1"))).status, 503);
  });
});
