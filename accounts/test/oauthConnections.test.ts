import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { captureLogs } from "@samu/server-kit/testing";
import { getConnector } from "../src/catalog.js";
import { RefreshRejected } from "../src/oauth.js";
import { OAuthConnections } from "../src/oauthConnections.js";
import { FakeOAuthProvider, FakeOAuthStore } from "./fakes.js";
import { ISSUER, UPSTREAM } from "./oauthFixtures.js";

const ME = "me";
const NOW = Date.parse("2026-12-02T12:00:00Z");
const constellation = getConnector("constellation") as NonNullable<
  ReturnType<typeof getConnector>
> & { auth: { kind: "oauth_mcp" } };

function setup() {
  const store = new FakeOAuthStore();
  const provider = new FakeOAuthProvider();
  const connections = new OAuthConnections({
    store,
    oauth: provider,
    now: () => NOW,
  });
  return { store, provider, connections };
}

const resolve = (connections: OAuthConnections) =>
  connections.resolve(ME, constellation, UPSTREAM);

let logs: string[];
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => mock.restoreAll());

describe("OAuthConnections.resolve", () => {
  test("a token with time left is returned as it is, with the catalog's tools and capability, and takes no lock", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation");
    const entry = await resolve(connections);
    assert.equal(entry?.accessToken, "access-1");
    assert.equal(entry?.auth, "oauth_mcp");
    assert.equal(entry?.upstreamUrl, UPSTREAM);
    assert.equal(entry?.capability, undefined, "an adapter has no capability");
    assert.deepEqual(Object.keys(entry?.tools ?? {}).sort(), [
      "file_info",
      "find_files",
      "grep_files",
      "list_shares",
      "read_file",
    ]);
    assert.equal(provider.refreshes.length, 0);
    assert.equal(store.lockCount, 0);
  });

  test("nothing without a connection", async () => {
    const { connections } = setup();
    assert.equal(await resolve(connections), undefined);
  });

  test("within 60 s of expiry the token is refreshed, resource-bound, and the new one stored", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW + 59_000),
    });
    const entry = await resolve(connections);
    assert.equal(entry?.accessToken, "access-2");
    assert.equal(provider.refreshes.length, 1);
    assert.equal(provider.refreshes[0]?.refreshToken, "refresh-1");
    assert.equal(provider.refreshes[0]?.connection.resource, UPSTREAM);
    const stored = store.connections[0];
    assert.equal(stored?.accessToken, "access-2");
    assert.equal(stored?.refreshToken, "refresh-2");
    assert.equal(stored?.status, "active");
  });

  test("61 s of life left is not refreshed", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW + 61_000),
    });
    await resolve(connections);
    assert.equal(provider.refreshes.length, 0);
  });

  test("a refresh that issues no new refresh token keeps the old one", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW - 1),
    });
    provider.refreshResult = () =>
      Promise.resolve({
        accessToken: "access-3",
        refreshToken: undefined,
        scope: undefined,
        expiresAt: new Date(NOW + 3_600_000),
      });
    await resolve(connections);
    assert.equal(store.connections[0]?.refreshToken, "refresh-1");
  });

  test("two concurrent resolves of an expiring token refresh once: the second re-reads under the lock", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW + 1_000),
    });
    const release = Promise.withResolvers<void>();
    provider.refreshResult = async () => {
      await release.promise;
      return {
        accessToken: "access-2",
        refreshToken: "refresh-2",
        scope: undefined,
        expiresAt: new Date(NOW + 3_600_000),
      };
    };
    const both = Promise.all([resolve(connections), resolve(connections)]);
    // Let both reach the lock before the refresh answers.
    await new Promise((r) => setTimeout(r, 10));
    release.resolve();
    const [a, b] = await both;
    assert.equal(provider.refreshes.length, 1, "exactly one refresh");
    assert.equal(a?.accessToken, "access-2");
    assert.equal(b?.accessToken, "access-2");
  });

  test("an OAuth error response (invalid_grant) marks the connection needs_reconnect and leaves it out", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW - 1),
    });
    provider.refreshResult = () =>
      Promise.reject(new RefreshRejected("invalid_grant"));
    assert.equal(await resolve(connections), undefined);
    assert.equal(store.connections[0]?.status, "needs_reconnect");
    assert.match(logs.join(""), /"reason":"invalid_grant"/);

    // Later requests don't try the dead refresh token again.
    assert.equal(await resolve(connections), undefined);
    assert.equal(provider.refreshes.length, 1);
  });

  test("a timeout or 5xx leaves the connection active and tries again next time", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW - 1),
    });
    provider.refreshResult = () =>
      Promise.reject(new DOMException("timed out", "TimeoutError"));
    assert.equal(await resolve(connections), undefined);
    assert.equal(store.connections[0]?.status, "active");
    assert.equal(store.connections[0]?.accessToken, "access-1");

    provider.refreshResult = () =>
      Promise.resolve({
        accessToken: "access-2",
        refreshToken: undefined,
        scope: undefined,
        expiresAt: new Date(NOW + 3_600_000),
      });
    assert.equal((await resolve(connections))?.accessToken, "access-2");
    assert.equal(provider.refreshes.length, 2);
  });

  test("an expired token with no refresh token needs a reconnect", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW - 1),
      refreshToken: undefined,
    });
    assert.equal(await resolve(connections), undefined);
    assert.equal(store.connections[0]?.status, "needs_reconnect");
    assert.equal(provider.refreshes.length, 0);
  });

  test("a connection recorded against another upstream URL is not connected, and says so in the log", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      resource: "https://old.example.invalid/mcp",
      accessTokenExpiresAt: new Date(NOW - 1),
    });
    assert.equal(await resolve(connections), undefined);
    assert.equal(provider.refreshes.length, 0, "no refresh for a stranger");
    assert.match(logs.join(""), /oauth_resource_mismatch/);
    assert.ok(!logs.join("").includes("access-1"));
  });

  test("a reconnect that lands while a refresh is in flight is not overwritten by it", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW - 1),
    });
    const release = Promise.withResolvers<void>();
    provider.refreshResult = async () => {
      await release.promise;
      return Promise.reject(new RefreshRejected("invalid_grant"));
    };
    const resolving = resolve(connections);
    await new Promise((r) => setTimeout(r, 10));
    const saving = store.saveConnection({
      principalId: ME,
      connectorId: "constellation",
      tokens: {
        accessToken: "access-new",
        refreshToken: "refresh-new",
        scope: undefined,
        expiresAt: new Date(NOW + 3_600_000),
      },
      issuer: ISSUER,
      tokenEndpoint: `${ISSUER}/token`,
      resource: UPSTREAM,
      clientId: "client",
      revocationEndpoint: null,
    });
    release.resolve();
    assert.equal(await resolving, undefined);
    await saving;
    // The dead refresh marked the old connection; the reconnect came after and made it active again.
    assert.equal(store.connections[0]?.status, "active");
    assert.equal(store.connections[0]?.accessToken, "access-new");
  });

  test("a connection that needs reconnecting is left out without a refresh", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", { status: "needs_reconnect" });
    assert.equal(await resolve(connections), undefined);
    assert.equal(provider.refreshes.length, 0);
  });

  test("never logs a token", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW - 1),
    });
    provider.refreshResult = () =>
      Promise.reject(new RefreshRejected("invalid_grant"));
    await resolve(connections);
    for (const secret of ["access-1", "refresh-1", "access-2", "refresh-2"])
      assert.ok(!logs.join("").includes(secret));
  });
});

describe("OAuthConnections.needsReconnect", () => {
  const report = (connections: OAuthConnections) =>
    connections.needsReconnect(ME, "constellation");

  test("a refresh that succeeds stores the new tokens and keeps the connection active, even for a fresh token", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation");
    assert.equal(await report(connections), "active");
    assert.equal(provider.refreshes.length, 1);
    assert.equal(store.connections[0]?.status, "active");
    assert.equal(store.connections[0]?.accessToken, "access-2");
  });

  test("invalid_grant marks the connection needs_reconnect and logs it", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation");
    provider.refreshResult = () =>
      Promise.reject(new RefreshRejected("invalid_grant"));
    assert.equal(await report(connections), "needs_reconnect");
    assert.equal(store.connections[0]?.status, "needs_reconnect");
    assert.match(logs.join(""), /oauth_needs_reconnect/);
  });

  test("any other failure changes nothing", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation");
    provider.refreshResult = () =>
      Promise.reject(new DOMException("timed out", "TimeoutError"));
    assert.equal(await report(connections), "active");
    assert.equal(store.connections[0]?.status, "active");
    assert.equal(store.connections[0]?.accessToken, "access-1");
  });

  test("no connection: nothing happens and nothing is refreshed", async () => {
    const { provider, connections } = setup();
    assert.equal(await report(connections), "needs_reconnect");
    assert.equal(provider.refreshes.length, 0);
  });

  test("an already dead connection is left alone", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", { status: "needs_reconnect" });
    assert.equal(await report(connections), "needs_reconnect");
    assert.equal(provider.refreshes.length, 0);
    assert.equal(store.connections[0]?.status, "needs_reconnect");
  });

  test("no refresh token to try: the connection needs reconnecting", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", { refreshToken: undefined });
    assert.equal(await report(connections), "needs_reconnect");
    assert.equal(provider.refreshes.length, 0);
    assert.equal(store.connections[0]?.status, "needs_reconnect");
  });

  test("running while a resolve's refresh is in flight waits for it, then forces a second refresh with the rotated token", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW + 1_000),
    });
    const release = Promise.withResolvers<void>();
    let call = 0;
    provider.refreshResult = async () => {
      call++;
      if (call === 1) await release.promise;
      return {
        accessToken: `access-${call + 1}`,
        refreshToken: `refresh-${call + 1}`,
        scope: undefined,
        expiresAt: new Date(NOW + 3_600_000),
      };
    };
    const resolving = resolve(connections);
    await new Promise((r) => setTimeout(r, 10));
    const reporting = report(connections);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(provider.refreshes.length, 1, "the report waits for the lock");
    release.resolve();
    assert.equal((await resolving)?.accessToken, "access-2");
    assert.equal(await reporting, "active");
    assert.equal(provider.refreshes.length, 2);
    assert.equal(provider.refreshes[1]?.refreshToken, "refresh-2");
    assert.equal(store.connections[0]?.status, "active");
    assert.equal(store.connections[0]?.accessToken, "access-3");
    assert.equal(store.lockCount, 2);
  });

  test("never logs a token", async () => {
    const { store, connections } = setup();
    store.addConnection(ME, "constellation");
    assert.equal(await report(connections), "active");
    assert.ok(!logs.join("").includes("access-"));
    assert.ok(!logs.join("").includes("refresh-"));
  });
});

describe("OAuthConnections.remove", () => {
  test("revokes the refresh token upstream, then deletes the connection", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation");
    await connections.remove(ME, "constellation");
    assert.deepEqual(provider.revocations, [
      {
        token: "refresh-1",
        kind: "refresh_token",
        endpoint: "https://as.example.invalid/revoke",
      },
    ]);
    assert.equal(store.connections.length, 0);
  });

  test("a failed revoke is logged and doesn't stop the delete", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation");
    provider.revokeFails = true;
    await connections.remove(ME, "constellation");
    assert.equal(store.connections.length, 0);
    assert.match(logs.join(""), /oauth_revoke_failed/);
    assert.ok(!logs.join("").includes("refresh-1"));
  });

  test("no revocation endpoint: nothing to call, still deleted", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", { revocationEndpoint: null });
    await connections.remove(ME, "constellation");
    assert.equal(provider.revocations.length, 0);
    assert.equal(store.connections.length, 0);
  });

  test("with no refresh token the access token is revoked instead", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", { refreshToken: undefined });
    await connections.remove(ME, "constellation");
    assert.equal(provider.revocations[0]?.kind, "access_token");
  });

  test("a delete waits for a refresh in flight, which then has nothing to write to", async () => {
    const { store, provider, connections } = setup();
    store.addConnection(ME, "constellation", {
      accessTokenExpiresAt: new Date(NOW - 1),
    });
    const release = Promise.withResolvers<void>();
    provider.refreshResult = async () => {
      await release.promise;
      return {
        accessToken: "access-2",
        refreshToken: "refresh-2",
        scope: undefined,
        expiresAt: new Date(NOW + 3_600_000),
      };
    };
    const resolving = resolve(connections);
    await new Promise((r) => setTimeout(r, 10));
    const removing = connections.remove(ME, "constellation");
    release.resolve();
    await resolving;
    await removing;
    assert.equal(store.connections.length, 0);
    // The delete revoked what the refresh had stored.
    assert.equal(provider.revocations[0]?.token, "refresh-2");
  });

  test("nothing to delete is 404 no_credential and revokes nothing", async () => {
    const { provider, connections } = setup();
    await assert.rejects(
      connections.remove(ME, "constellation"),
      (e) =>
        e instanceof HttpError &&
        e.status === 404 &&
        e.reason === "no_credential",
    );
    assert.equal(provider.revocations.length, 0);
  });
});

describe("OAuthConnections.statuses", () => {
  test("a connection recorded against another upstream URL is left out", async () => {
    const { store, connections } = setup();
    store.addConnection(ME, "constellation", {
      resource: "https://old.example.invalid/mcp",
    });
    assert.equal((await connections.statuses(ME, () => UPSTREAM)).size, 0);
    assert.match(logs.join(""), /oauth_resource_mismatch/);
  });

  test("reports the principal's own connections only", async () => {
    const { store, connections } = setup();
    store.addConnection(ME, "constellation", { status: "needs_reconnect" });
    store.addConnection("other", "constellation");
    const statuses = await connections.statuses(ME, () => UPSTREAM);
    assert.deepEqual([...statuses.keys()], ["constellation"]);
    assert.equal(statuses.get("constellation")?.status, "needs_reconnect");
  });
});
