import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { captureLogs } from "@samu/server-kit/testing";
import { APP_REDIRECT_URI } from "@samu/server-kit";
import {
  ConnectFailure,
  guardedFetch,
  OAuthClient,
  RefreshRejected,
} from "../src/oauth.js";
import {
  asMetadata,
  AS_URL,
  CLIENT_ID,
  goodRoutes,
  hangingFetch,
  ISSUER,
  json,
  makeOAuth,
  PRM_URL,
  prm,
  UPSTREAM,
  type Handler,
} from "./oauthFixtures.js";

const client = makeOAuth;
const REDIRECT = APP_REDIRECT_URI;

let logs: string[];
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => mock.restoreAll());

async function discoveryFailure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof HttpError, String(e));
    assert.equal(e.status, 502);
    assert.equal(e.reason, "upstream_discovery_failed");
    return;
  }
  assert.fail("expected discovery to fail");
}

describe("OAuthClient.discover", () => {
  test("reads the path-inserted protected-resource metadata, then the authorization server's", async () => {
    const { oauth, calls } = client(goodRoutes());
    assert.deepEqual(await oauth.discover(UPSTREAM), {
      issuer: ISSUER,
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint: `${ISSUER}/token`,
      revocationEndpoint: `${ISSUER}/revoke`,
      issParameterSupported: true,
    });
    assert.deepEqual(
      calls.map((c) => c.url),
      [PRM_URL, AS_URL],
    );
    assert.ok(calls.every((c) => c.redirect === "manual"));
  });

  test("no revocation endpoint is null; no iss support is false", async () => {
    const { oauth } = client({
      ...goodRoutes(),
      [AS_URL]: () =>
        json(
          asMetadata({
            revocation_endpoint: undefined,
            authorization_response_iss_parameter_supported: undefined,
          }),
        ),
    });
    const discovery = await oauth.discover(UPSTREAM);
    assert.equal(discovery.revocationEndpoint, null);
    assert.equal(discovery.issParameterSupported, false);
  });

  test("no protected-resource metadata is a failure, and the origin is not tried instead", async () => {
    const { oauth, calls } = client({
      [AS_URL]: () => json(asMetadata()),
      "https://mcp.example.invalid/.well-known/oauth-protected-resource": () =>
        json(prm()),
    });
    await discoveryFailure(oauth.discover(UPSTREAM));
    assert.deepEqual(
      calls.map((c) => c.url),
      [PRM_URL],
    );
  });

  test("a resource that isn't the upstream URL is a failure", async () => {
    const { oauth } = client({
      ...goodRoutes(),
      [PRM_URL]: () =>
        json(prm({ resource: "https://other.example.invalid/mcp" })),
    });
    await discoveryFailure(oauth.discover(UPSTREAM));
  });

  test("metadata naming no authorization server is a failure", async () => {
    for (const body of [
      prm({ authorization_servers: undefined }),
      prm({ authorization_servers: [] }),
    ]) {
      const { oauth } = client({
        ...goodRoutes(),
        [PRM_URL]: () => json(body),
      });
      await discoveryFailure(oauth.discover(UPSTREAM));
    }
  });

  test("an authorization server whose issuer isn't the URL it was found at is a failure", async () => {
    const { oauth } = client({
      ...goodRoutes(),
      [AS_URL]: () =>
        json(asMetadata({ issuer: "https://evil.example.invalid" })),
    });
    await discoveryFailure(oauth.discover(UPSTREAM));
  });

  test("an authorization server without S256 is a failure", async () => {
    for (const methods of [undefined, [], ["plain"]]) {
      const { oauth } = client({
        ...goodRoutes(),
        [AS_URL]: () =>
          json(asMetadata({ code_challenge_methods_supported: methods })),
      });
      await discoveryFailure(oauth.discover(UPSTREAM));
    }
  });

  test("a plaintext authorization server, or a plaintext endpoint in its metadata, is a failure", async () => {
    const plainIssuer = client({
      ...goodRoutes(),
      [PRM_URL]: () =>
        json(prm({ authorization_servers: ["http://as.internal"] })),
    });
    await discoveryFailure(plainIssuer.oauth.discover(UPSTREAM));
    assert.ok(
      plainIssuer.calls.every((c) => c.url.startsWith("https:")),
      "nothing plaintext is fetched",
    );
    for (const field of [
      "authorization_endpoint",
      "token_endpoint",
      "revocation_endpoint",
    ]) {
      const { oauth } = client({
        ...goodRoutes(),
        [AS_URL]: () => json(asMetadata({ [field]: "http://as.internal/x" })),
      });
      await discoveryFailure(oauth.discover(UPSTREAM));
    }
  });

  test("a plaintext upstream URL is never fetched", async () => {
    const { oauth, calls } = client(goodRoutes());
    await discoveryFailure(oauth.discover("http://mcp.example.invalid/mcp"));
    assert.equal(calls.length, 0);
  });

  test("a redirect is not followed", async () => {
    const { oauth, calls } = client({
      ...goodRoutes(),
      [PRM_URL]: () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:8080/admin" },
        }),
    });
    await discoveryFailure(oauth.discover(UPSTREAM));
    assert.equal(calls.length, 1);
  });

  test("a body over the cap and a server that never answers are failures", async () => {
    const big = client(
      {
        ...goodRoutes(),
        [PRM_URL]: () => json(prm({ padding: "x".repeat(2_000) })),
      },
      { maxBodyBytes: 1_000 },
    );
    await discoveryFailure(big.oauth.discover(UPSTREAM));

    const timed = new OAuthClient({
      clientId: CLIENT_ID,
      fetchFn: hangingFetch,
      timeoutMs: 20,
    });
    await discoveryFailure(timed.discover(UPSTREAM));
  });

  test("garbage instead of JSON is a failure that logs no response content", async () => {
    const { oauth } = client({
      ...goodRoutes(),
      [PRM_URL]: () =>
        new Response("<html>secret-ish</html>", {
          headers: { "content-type": "text/html" },
        }),
    });
    await discoveryFailure(oauth.discover(UPSTREAM));
    assert.ok(!logs.join("").includes("secret-ish"));
  });
});

describe("guardedFetch", () => {
  test("refuses http, never follows redirects, and caps the body", async () => {
    let seen: RequestInit | undefined;
    const guarded = guardedFetch(
      (_url, init) => {
        seen = init;
        return Promise.resolve(new Response("x".repeat(50)));
      },
      1_000,
      10,
    );
    await assert.rejects(guarded("http://a.example.invalid/", {}));
    await assert.rejects(
      guarded("https://a.example.invalid/", {}),
      /too large/,
    );
    assert.equal(seen?.redirect, "manual");
    assert.ok(seen?.signal instanceof AbortSignal);
  });

  test("passes a small body and the status through", async () => {
    const guarded = guardedFetch(
      () => Promise.resolve(new Response('{"a":1}', { status: 201 })),
      1_000,
      100,
    );
    const response = await guarded("https://a.example.invalid/", {});
    assert.equal(response.status, 201);
    assert.equal(await response.text(), '{"a":1}');
  });

  test("bodiless statuses survive", async () => {
    const guarded = guardedFetch(
      () => Promise.resolve(new Response(null, { status: 204 })),
      1_000,
      100,
    );
    assert.equal((await guarded("https://a.example.invalid/", {})).status, 204);
  });
});

describe("OAuthClient.authorizationUrl", () => {
  test("carries every parameter the contract lists, and nothing from the request that isn't ours", async () => {
    const { oauth } = client(goodRoutes());
    const discovery = await oauth.discover(UPSTREAM);
    const url = new URL(
      oauth.authorizationUrl(discovery, {
        scopes: ["relay", "offline_access"],
        state: "state-value",
        challenge: "challenge-value",
        resource: UPSTREAM,
      }),
    );
    assert.equal(`${url.origin}${url.pathname}`, `${ISSUER}/authorize`);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      scope: "relay offline_access",
      state: "state-value",
      code_challenge: "challenge-value",
      code_challenge_method: "S256",
      resource: UPSTREAM,
    });
  });

  test("newPkce gives an S256 challenge of the verifier", async () => {
    const { oauth } = client(goodRoutes());
    const { verifier, challenge } = await oauth.newPkce();
    const { createHash } = await import("node:crypto");
    assert.equal(
      challenge,
      createHash("sha256").update(verifier).digest("base64url"),
    );
  });
});

const flow = {
  issuer: ISSUER,
  tokenEndpoint: `${ISSUER}/token`,
  resource: UPSTREAM,
  verifier: "verifier-value",
  issRequired: true,
};
const tokenResponse = (overrides: Record<string, unknown> = {}) =>
  json({
    access_token: "access-new",
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: "refresh-new",
    scope: "relay offline_access",
    ...overrides,
  });

describe("OAuthClient.exchange", () => {
  test("sends the code with PKCE, the client id and the resource, with no client secret", async () => {
    const { oauth, calls } = client({
      [`${ISSUER}/token`]: () => tokenResponse(),
    });
    const before = Date.now();
    const tokens = await oauth.exchange(flow, "s", {
      code: "code-1",
      iss: ISSUER,
    });
    assert.equal(tokens.accessToken, "access-new");
    assert.equal(tokens.refreshToken, "refresh-new");
    assert.equal(tokens.scope, "relay offline_access");
    assert.ok((tokens.expiresAt?.getTime() ?? 0) >= before + 3_600_000 - 1000);
    const body = calls[0]?.body;
    assert.deepEqual(Object.fromEntries(body ?? []), {
      grant_type: "authorization_code",
      code: "code-1",
      code_verifier: "verifier-value",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      resource: UPSTREAM,
    });
  });

  test("a response without expires_in has no expiry", async () => {
    const { oauth } = client({
      [`${ISSUER}/token`]: () => tokenResponse({ expires_in: undefined }),
    });
    const tokens = await oauth.exchange(flow, "s", { code: "c", iss: ISSUER });
    assert.equal(tokens.expiresAt, null);
  });

  test("an iss that isn't the recorded issuer is issuer_mismatch, and no token request is made", async () => {
    const { oauth, calls } = client({
      [`${ISSUER}/token`]: () => tokenResponse(),
    });
    await assert.rejects(
      oauth.exchange(flow, "s", {
        code: "c",
        iss: "https://evil.example.invalid",
      }),
      (e) => e instanceof ConnectFailure && e.reason === "issuer_mismatch",
    );
    assert.equal(calls.length, 0);
  });

  test("a missing iss is issuer_mismatch when the server requires it, and fine when it doesn't", async () => {
    const { oauth, calls } = client({
      [`${ISSUER}/token`]: () => tokenResponse(),
    });
    await assert.rejects(
      oauth.exchange(flow, "s", { code: "c" }),
      (e) => e instanceof ConnectFailure && e.reason === "issuer_mismatch",
    );
    assert.equal(calls.length, 0);
    const tokens = await oauth.exchange({ ...flow, issRequired: false }, "s", {
      code: "c",
    });
    assert.equal(tokens.accessToken, "access-new");
  });

  test("an error from the authorization server is authorization_denied", async () => {
    const { oauth, calls } = client({});
    await assert.rejects(
      oauth.exchange(flow, "s", { error: "access_denied", iss: ISSUER }),
      (e) => e instanceof ConnectFailure && e.reason === "authorization_denied",
    );
    assert.equal(calls.length, 0);
  });

  test("a rejected code, a server error, or no code at all is token_exchange_failed, without logging the code", async () => {
    for (const handler of [
      () => json({ error: "invalid_grant" }, 400),
      () => new Response("down", { status: 503 }),
    ]) {
      const { oauth } = client({ [`${ISSUER}/token`]: handler });
      await assert.rejects(
        oauth.exchange(flow, "s", { code: "code-secret", iss: ISSUER }),
        (e) =>
          e instanceof ConnectFailure && e.reason === "token_exchange_failed",
      );
    }
    const { oauth } = client({ [`${ISSUER}/token`]: () => tokenResponse() });
    await assert.rejects(
      oauth.exchange(flow, "s", { iss: ISSUER }),
      (e) =>
        e instanceof ConnectFailure && e.reason === "token_exchange_failed",
    );
    assert.ok(!logs.join("").includes("code-secret"));
    assert.ok(!logs.join("").includes("verifier-value"));
  });
});

describe("OAuthClient.refresh", () => {
  const connection = {
    issuer: ISSUER,
    tokenEndpoint: `${ISSUER}/token`,
    resource: UPSTREAM,
  };

  test("sends the refresh token with the resource and returns the new set", async () => {
    const { oauth, calls } = client({
      [`${ISSUER}/token`]: () =>
        tokenResponse({ refresh_token: undefined, access_token: "access-r" }),
    });
    const tokens = await oauth.refresh(connection, "refresh-old");
    assert.equal(tokens.accessToken, "access-r");
    assert.equal(tokens.refreshToken, undefined);
    assert.deepEqual(Object.fromEntries(calls[0]?.body ?? []), {
      grant_type: "refresh_token",
      refresh_token: "refresh-old",
      client_id: CLIENT_ID,
      resource: UPSTREAM,
    });
  });

  test("invalid_grant (400) is RefreshRejected", async () => {
    const { oauth } = client({
      [`${ISSUER}/token`]: () => json({ error: "invalid_grant" }, 400),
    });
    await assert.rejects(
      oauth.refresh(connection, "r"),
      (e) => e instanceof RefreshRejected && e.error === "invalid_grant",
    );
  });

  test("only invalid_grant is RefreshRejected: other OAuth errors, 5xx, 429, a garbled body and a timeout are transient", async () => {
    const answers: Handler[] = [
      () => json({ error: "invalid_client" }, 401),
      () => json({ error: "invalid_request" }, 400),
      () => json({ error: "invalid_scope" }, 400),
      () => json({ error: "unauthorized_client" }, 403),
      () => new Response("down", { status: 503 }),
      () => json({ error: "server_error" }, 500),
      () => json({ error: "temporarily_unavailable" }, 429),
      () =>
        new Response("<html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    ];
    for (const handler of answers) {
      const { oauth } = client({ [`${ISSUER}/token`]: handler });
      await assert.rejects(
        oauth.refresh(connection, "r"),
        (e) => !(e instanceof RefreshRejected),
      );
    }
    const timed = new OAuthClient({
      clientId: CLIENT_ID,
      fetchFn: hangingFetch,
      timeoutMs: 20,
    });
    await assert.rejects(
      timed.refresh(connection, "r"),
      (e) => !(e instanceof RefreshRejected),
    );
  });
});

describe("OAuthClient.revoke", () => {
  const target = { issuer: ISSUER, revocationEndpoint: `${ISSUER}/revoke` };

  test("posts the token with its type hint", async () => {
    const { oauth, calls } = client({
      [`${ISSUER}/revoke`]: () => new Response(null, { status: 200 }),
    });
    await oauth.revoke(target, "refresh-1", "refresh_token");
    assert.deepEqual(Object.fromEntries(calls[0]?.body ?? []), {
      token: "refresh-1",
      token_type_hint: "refresh_token",
      client_id: CLIENT_ID,
    });
  });

  test("a failing endpoint throws, for the caller to log", async () => {
    const { oauth } = client({
      [`${ISSUER}/revoke`]: () => new Response("no", { status: 500 }),
    });
    await assert.rejects(oauth.revoke(target, "t", "access_token"));
  });
});
