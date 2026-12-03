import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { APP_REDIRECT_URI, HttpError } from "@samu/server-kit";
import { captureLogs } from "@samu/server-kit/testing";
import { ConnectService, finishError, PENDING_TTL_MS } from "../src/connect.js";
import { OAuthConnections } from "../src/oauthConnections.js";
import { FakeOAuthStore } from "./fakes.js";
import {
  asMetadata,
  AS_URL,
  CLIENT_ID,
  goodRoutes,
  ISSUER,
  json,
  makeOAuth,
  UPSTREAM,
} from "./oauthFixtures.js";

const REDIRECT = APP_REDIRECT_URI;
const ME = "me";
const NOW = Date.parse("2026-12-02T12:00:00Z");

function setup(
  options: {
    upstreamUrl?: string | undefined;
    metadata?: Record<string, unknown>;
    token?: () => Response;
  } = {},
) {
  const served = { metadata: options.metadata ?? asMetadata() };
  const { oauth, calls: requests } = makeOAuth({
    ...goodRoutes(),
    [AS_URL]: () => json(served.metadata),
    [`${ISSUER}/token`]: () => (options.token ?? tokenResponse)(),
    [`${ISSUER}/revoke`]: () => new Response(null, { status: 200 }),
  });
  const store = new FakeOAuthStore();
  const clock = { now: NOW };
  const connections = new OAuthConnections({ store, oauth });
  const service = new ConnectService({
    store,
    oauth,
    connections,
    upstreamUrls: {
      CONSTELLATION_MCP_URL:
        "upstreamUrl" in options ? options.upstreamUrl : UPSTREAM,
    },
    now: () => clock.now,
  });
  return { service, store, requests, clock, served };
}

const tokenResponse = () =>
  json({
    access_token: "access-new",
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: "refresh-new",
    scope: "relay offline_access",
  });

/** Starts a flow and returns the `state` the browser would carry back. */
async function start(parts: ReturnType<typeof setup>, principal = ME) {
  const { authorizationUrl } = await parts.service.start(
    principal,
    "constellation",
  );
  const url = new URL(authorizationUrl);
  return { url, state: url.searchParams.get("state") as string };
}

let logs: string[];
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => mock.restoreAll());

describe("ConnectService.start", () => {
  test("answers the authorization URL with every parameter, and keeps only the state's hash, bound to principal and connector", async () => {
    const parts = setup();
    const { url, state } = await start(parts);
    assert.equal(`${url.origin}${url.pathname}`, `${ISSUER}/authorize`);
    const params = Object.fromEntries(url.searchParams);
    assert.equal(params.response_type, "code");
    assert.equal(params.client_id, CLIENT_ID);
    assert.equal(params.redirect_uri, REDIRECT);
    assert.equal(params.scope, "relay offline_access");
    assert.equal(params.resource, UPSTREAM);
    assert.equal(params.code_challenge_method, "S256");
    assert.match(state, /^[A-Za-z0-9_-]{43}$/, "32 bytes, base64url");

    const [pending] = parts.store.pendings;
    assert.equal(parts.store.pendings.length, 1);
    assert.deepEqual(
      pending?.stateHash,
      createHash("sha256").update(state).digest(),
    );
    assert.equal(pending?.principalId, ME);
    assert.equal(pending?.connectorId, "constellation");
    assert.equal(pending?.issuer, ISSUER);
    assert.equal(pending?.issRequired, true);
    assert.equal(pending?.tokenEndpoint, `${ISSUER}/token`);
    assert.equal(pending?.resource, UPSTREAM);
    assert.equal(pending?.revocationEndpoint, `${ISSUER}/revoke`);
    assert.equal(pending?.expiresAt.getTime(), NOW + PENDING_TTL_MS);
    assert.equal(
      createHash("sha256")
        .update(pending?.verifier ?? "")
        .digest("base64url"),
      params.code_challenge,
    );
    assert.ok(!logs.join("").includes(state));
    assert.ok(!logs.join("").includes(pending?.verifier ?? "?"));
  });

  test("each start has a fresh state", async () => {
    const parts = setup();
    const a = await start(parts);
    const b = await start(parts);
    assert.notEqual(a.state, b.state);
  });

  test("unknown connector 404, API-key connector 409 wrong_auth_kind, no upstream URL 409 connector_unavailable", async () => {
    const parts = setup();
    const reasons = async (id: string, service = parts.service) => {
      try {
        await service.start(ME, id);
      } catch (e) {
        assert.ok(e instanceof HttpError);
        return `${e.status} ${e.reason}`;
      }
      return "no error";
    };
    assert.equal(await reasons("nope"), "404 unknown_connector");
    assert.equal(await reasons("brave"), "409 wrong_auth_kind");
    const unavailable = setup({ upstreamUrl: undefined });
    assert.equal(
      await reasons("constellation", unavailable.service),
      "409 connector_unavailable",
    );
    assert.equal(parts.store.pendings.length, 0);
  });

  test("failed discovery is 502 upstream_discovery_failed and leaves no pending flow", async () => {
    const parts = setup({
      metadata: asMetadata({ issuer: "https://x.invalid" }),
    });
    await assert.rejects(
      parts.service.start(ME, "constellation"),
      (e) => e instanceof HttpError && e.reason === "upstream_discovery_failed",
    );
    assert.equal(parts.store.pendings.length, 0);
  });
});

const UNKNOWN = "x".repeat(43);

/** Awaits a finish that must fail with the given reason. */
const failsWith = (promise: Promise<unknown>, reason: string) =>
  assert.rejects(
    promise,
    (e) => e instanceof HttpError && e.reason === reason,
    reason,
  );

describe("ConnectService.finish", () => {
  test("a good finish stores the tokens for the pending principal and connector, and exchanges with the resource", async () => {
    const parts = setup();
    const { state } = await start(parts);
    await parts.service.finish(ME, "constellation", {
      state,
      code: "code-1",
      iss: ISSUER,
    });
    const [connection] = parts.store.connections;
    assert.equal(parts.store.connections.length, 1);
    assert.equal(connection?.ownerId, ME);
    assert.equal(connection?.connectorId, "constellation");
    assert.equal(connection?.status, "active");
    assert.equal(connection?.accessToken, "access-new");
    assert.equal(connection?.refreshToken, "refresh-new");
    assert.equal(connection?.issuer, ISSUER);
    assert.equal(connection?.resource, UPSTREAM);
    assert.equal(connection?.clientId, CLIENT_ID);
    assert.equal(connection?.revocationEndpoint, `${ISSUER}/revoke`);

    const exchange = parts.requests.find((r) => r.url === `${ISSUER}/token`);
    assert.equal(exchange?.body.get("resource"), UPSTREAM);
    assert.equal(exchange?.body.get("code"), "code-1");
    assert.equal(
      exchange?.body.get("code_verifier"),
      parts.store.pendings[0]?.verifier,
    );
    const text = logs.join("");
    for (const secret of ["code-1", state, "access-new", "refresh-new"])
      assert.ok(!text.includes(secret), `log leaks ${secret}`);
  });

  test("a new connection replaces the old one under the same row, and the old refresh token is revoked", async () => {
    const parts = setup();
    const old = parts.store.addConnection(ME, "constellation", {
      status: "needs_reconnect",
      accessToken: "access-old",
      refreshToken: "refresh-old",
    });
    const { state } = await start(parts);
    await parts.service.finish(ME, "constellation", {
      state,
      code: "c",
      iss: ISSUER,
    });
    assert.equal(parts.store.connections.length, 1);
    assert.equal(parts.store.connections[0]?.id, old.id);
    assert.equal(parts.store.connections[0]?.status, "active");
    assert.equal(parts.store.connections[0]?.accessToken, "access-new");
    const revoke = parts.requests.find((r) => r.url === `${ISSUER}/revoke`);
    assert.equal(revoke?.body.get("token"), "refresh-old");
  });

  test("replaying a used state is invalid_state, and creates nothing", async () => {
    const parts = setup();
    const { state } = await start(parts);
    await parts.service.finish(ME, "constellation", {
      state,
      code: "c",
      iss: ISSUER,
    });
    parts.store.connections = [];
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        code: "c",
        iss: ISSUER,
      }),
      "invalid_state",
    );
    assert.equal(parts.store.connections.length, 0);
  });

  test("a state that fails verification is still used up", async () => {
    const parts = setup();
    const { state } = await start(parts);
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        code: "c",
        iss: "https://evil.example.invalid",
      }),
      "issuer_mismatch",
    );
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        code: "c",
        iss: ISSUER,
      }),
      "invalid_state",
    );
    assert.equal(parts.store.connections.length, 0);
  });

  test("an expired state is invalid_state", async () => {
    const parts = setup();
    const { state } = await start(parts);
    parts.clock.now += PENDING_TTL_MS + 1;
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        code: "c",
        iss: ISSUER,
      }),
      "invalid_state",
    );
    assert.equal(parts.store.connections.length, 0);
  });

  test("an unknown state is invalid_state; so is one whose connector or upstream is gone", async () => {
    const parts = setup();
    await failsWith(
      parts.service.finish(ME, "constellation", { state: UNKNOWN }),
      "invalid_state",
    );

    // A flow for a connector the catalog doesn't have, and one for a different upstream URL.
    const { state } = await start(parts);
    (parts.store.pendings[0] as { connectorId: string }).connectorId = "brave";
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        code: "c",
        iss: ISSUER,
      }),
      "invalid_state",
    );
    const moved = setup();
    const second = await start(moved);
    (moved.store.pendings[0] as { resource: string }).resource =
      "https://old.example.invalid/mcp";
    await failsWith(
      moved.service.finish(ME, "constellation", {
        state: second.state,
        code: "c",
        iss: ISSUER,
      }),
      "invalid_state",
    );
    assert.equal(parts.store.connections.length, 0);
    assert.equal(moved.store.connections.length, 0);
  });

  test("a missing iss is issuer_mismatch when the server's metadata says it supports iss", async () => {
    const parts = setup();
    const { state } = await start(parts);
    await failsWith(
      parts.service.finish(ME, "constellation", { state, code: "c" }),
      "issuer_mismatch",
    );
    assert.equal(parts.store.connections.length, 0);
    assert.ok(!parts.requests.some((r) => r.url === `${ISSUER}/token`));
  });

  test("a failed finish makes no network call", async () => {
    const parts = setup();
    const { state } = await start(parts);
    const before = parts.requests.length;
    await failsWith(
      parts.service.finish(ME, "constellation", { state, code: "c" }),
      "issuer_mismatch",
    );
    const after = parts.requests.slice(before).map((r) => r.url);
    assert.deepEqual(after, []);
  });

  test("a missing iss is accepted when the server doesn't support the parameter", async () => {
    const parts = setup({
      metadata: asMetadata({
        authorization_response_iss_parameter_supported: undefined,
      }),
    });
    const { state } = await start(parts);
    await parts.service.finish(ME, "constellation", { state, code: "c" });
    assert.equal(parts.store.connections.length, 1);
  });

  test("an error from the authorization server is authorization_denied", async () => {
    const parts = setup();
    const { state } = await start(parts);
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        error: "access_denied",
        iss: ISSUER,
      }),
      "authorization_denied",
    );
    assert.equal(parts.store.connections.length, 0);
  });

  test("no code and no error is token_exchange_failed, not issuer_mismatch", async () => {
    const parts = setup();
    const { state } = await start(parts);
    await failsWith(
      parts.service.finish(ME, "constellation", { state, iss: ISSUER }),
      "token_exchange_failed",
    );
    assert.equal(parts.store.connections.length, 0);
  });

  test("a rejected code is token_exchange_failed", async () => {
    const parts = setup({ token: () => json({ error: "invalid_grant" }, 400) });
    const { state } = await start(parts);
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        code: "c",
        iss: ISSUER,
      }),
      "token_exchange_failed",
    );
    assert.equal(parts.store.connections.length, 0);
  });

  test("a state started by another principal is invalid_state, creates nothing, and is used up", async () => {
    const parts = setup();
    const { state } = await start(parts, "someone-else");
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        code: "c",
        iss: ISSUER,
      }),
      "invalid_state",
    );
    assert.equal(parts.store.connections.length, 0);
    assert.ok(!parts.requests.some((r) => r.url === `${ISSUER}/token`));
    // The rightful owner can't use it any more either.
    await failsWith(
      parts.service.finish("someone-else", "constellation", {
        state,
        code: "c",
        iss: ISSUER,
      }),
      "invalid_state",
    );
  });

  test("a state finished under another connector is invalid_state, and used up", async () => {
    const parts = setup();
    const { state } = await start(parts);
    await failsWith(
      parts.service.finish(ME, "brave", { state, code: "c" }),
      "invalid_state",
    );
    assert.equal(parts.store.connections.length, 0);
    await failsWith(
      parts.service.finish(ME, "constellation", {
        state,
        code: "c",
        iss: ISSUER,
      }),
      "invalid_state",
    );
  });

  test("finishError maps each reason to its status", () => {
    assert.deepEqual(
      (
        [
          "invalid_state",
          "authorization_denied",
          "issuer_mismatch",
          "token_exchange_failed",
        ] as const
      ).map((r) => `${finishError(r).status} ${finishError(r).reason}`),
      [
        "400 invalid_state",
        "400 authorization_denied",
        "400 issuer_mismatch",
        "502 token_exchange_failed",
      ],
    );
  });

  test("a malformed body is a 400: no state, wrong types, oversized values", async () => {
    const parts = setup();
    for (const body of [
      {},
      { state: 1 },
      { state: "" },
      { state: "s", code: 5 },
      { state: "s", iss: "x".repeat(5_000) },
      { state: "x".repeat(257) },
      { state: "s", error: "x".repeat(2_049) },
    ])
      await assert.rejects(
        parts.service.finish(ME, "constellation", body),
        (e) => e instanceof HttpError && e.status === 400,
        JSON.stringify(body).slice(0, 40),
      );
  });
});
