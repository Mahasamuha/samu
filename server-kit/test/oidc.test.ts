import assert from "node:assert/strict";
import { test } from "node:test";
import { OidcDiscovery } from "../src/oidc.js";

const ISSUER = "https://idp.example.invalid/application/o/samu/";

function setup(document: () => Response) {
  const state = { calls: 0 };
  const discovery = new OidcDiscovery({
    issuerUrl: ISSUER,
    fetchFn: (input) => {
      state.calls++;
      assert.equal(
        input instanceof Request ? input.url : input.toString(),
        `${ISSUER}.well-known/openid-configuration`,
      );
      return Promise.resolve(document());
    },
  });
  return { discovery, state };
}

const good = () =>
  Response.json({
    issuer: ISSUER,
    jwks_uri: "https://idp.example.invalid/keys",
    userinfo_endpoint: "https://idp.example.invalid/userinfo",
  });

test("one fetch serves every endpoint, and a good document is kept", async () => {
  const { discovery, state } = setup(good);
  assert.equal(await discovery.jwksUri(), "https://idp.example.invalid/keys");
  assert.equal(
    await discovery.userinfoEndpoint(),
    "https://idp.example.invalid/userinfo",
  );
  await discovery.jwksUri();
  assert.equal(state.calls, 1);
});

test("a failed fetch is tried again on the next call", async () => {
  let up = false;
  const { discovery, state } = setup(() =>
    up ? good() : new Response(null, { status: 503 }),
  );
  await assert.rejects(discovery.jwksUri(), /discovery returned 503/);
  up = true;
  assert.equal(await discovery.jwksUri(), "https://idp.example.invalid/keys");
  assert.equal(state.calls, 2);
});

test("a network failure reports only the error name", async () => {
  const discovery = new OidcDiscovery({
    issuerUrl: ISSUER,
    fetchFn: () => Promise.reject(new TypeError("connect to 10.0.0.1 failed")),
  });
  await assert.rejects(
    discovery.jwksUri(),
    (e) => e instanceof Error && e.message === "discovery failed: TypeError",
  );
});

test("a document for another issuer, or not an object, is refused", async () => {
  for (const reply of [
    () =>
      Response.json({
        issuer: "https://other.invalid/",
        jwks_uri: "https://x.invalid/k",
      }),
    () => Response.json([]),
    () => new Response("nope"),
  ]) {
    const { discovery } = setup(reply);
    await assert.rejects(discovery.jwksUri());
  }
});

test("an endpoint that is missing, unparseable or not https is refused, and the document is fetched again", async () => {
  for (const value of [
    undefined,
    "not a url",
    "http://idp.invalid/keys",
    "ftp://x/",
  ]) {
    const { discovery, state } = setup(() =>
      Response.json({ issuer: ISSUER, jwks_uri: value }),
    );
    await assert.rejects(discovery.jwksUri());
    await assert.rejects(discovery.jwksUri());
    assert.equal(state.calls, 2, String(value));
  }
});
