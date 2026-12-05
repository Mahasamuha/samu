import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { HttpError, SERVICE_TOKEN_HEADER } from "@samu/server-kit";
import { captureLogs } from "@samu/server-kit/testing";
import { AccountsCredentials } from "../src/credentials.js";

const SECRET = "provider-key-do-not-log";
let logs: string[];
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => mock.restoreAll());

function client(respond: (init: RequestInit) => Response | Error) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    const reply = respond(init);
    return reply instanceof Error
      ? Promise.reject(reply)
      : Promise.resolve(reply);
  }) as unknown as typeof fetch;
  return {
    calls,
    credentials: new AccountsCredentials({
      baseUrl: "http://accounts.invalid:8080",
      serviceToken: "service-token",
      fetchFn,
    }),
  };
}

const resolved = (body: unknown) => new Response(JSON.stringify(body));

describe("AccountsCredentials", () => {
  test("posts to /internal/resolve with the service token and the caller's internal token", async () => {
    const { calls, credentials } = client(() =>
      resolved({
        resolved: {
          brave: {
            credentialId: "c1",
            auth: "api_key",
            fields: { apiKey: SECRET },
          },
        },
      }),
    );
    const result = await credentials.resolve("Bearer internal", ["brave"]);
    assert.deepEqual(result, { brave: { fields: { apiKey: SECRET } } });
    assert.equal(
      calls[0]?.url,
      "http://accounts.invalid:8080/internal/resolve",
    );
    assert.equal(calls[0]?.init.method, "POST");
    assert.deepEqual(calls[0]?.init.headers, {
      "content-type": "application/json",
      [SERVICE_TOKEN_HEADER]: "service-token",
      authorization: "Bearer internal",
    });
    assert.equal(calls[0]?.init.body, '{"connectors":["brave"]}');
  });

  test("omits the connector list to ask for all", async () => {
    const { calls, credentials } = client(() => resolved({ resolved: {} }));
    await credentials.resolve("Bearer internal");
    assert.equal(calls[0]?.init.body, "{}");
  });

  test("reads OAuth entries next to API keys: token, https upstream and the allowlisted tool names", async () => {
    const { credentials } = client(() =>
      resolved({
        resolved: {
          brave: { auth: "api_key", fields: { apiKey: SECRET } },
          constellation: {
            credentialId: "c2",
            auth: "oauth_mcp",
            accessToken: SECRET,
            upstreamUrl: "https://files.example.invalid/mcp",
            tools: {
              list_shares: { readOnlyHint: true },
              find_files: { readOnlyHint: true },
            },
          },
        },
      }),
    );
    assert.deepEqual(await credentials.resolve("Bearer x"), {
      brave: { fields: { apiKey: SECRET } },
      constellation: {
        accessToken: SECRET,
        upstreamUrl: "https://files.example.invalid/mcp",
        tools: ["list_shares", "find_files"],
      },
    });
  });

  test("drops malformed entries and an OAuth upstream that isn't https", async () => {
    const { credentials } = client(() =>
      resolved({
        resolved: {
          weird: { auth: "api_key" },
          plain: {
            auth: "oauth_mcp",
            accessToken: SECRET,
            upstreamUrl: "http://files.example.invalid/mcp",
            tools: {},
          },
          garbage: {
            auth: "oauth_mcp",
            accessToken: SECRET,
            upstreamUrl: "not a url",
            tools: {},
          },
          notoken: {
            auth: "oauth_mcp",
            upstreamUrl: "https://files.example.invalid/mcp",
            tools: {},
          },
          notools: {
            auth: "oauth_mcp",
            accessToken: SECRET,
            upstreamUrl: "https://files.example.invalid/mcp",
          },
          unknown: { auth: "something" },
          nothing: null,
        },
      }),
    );
    assert.deepEqual(await credentials.resolve("Bearer x"), {});
  });

  test("markNeedsReconnect posts with both tokens and no body, and returns the status accounts answers", async () => {
    for (const status of ["active", "needs_reconnect"] as const) {
      const { calls, credentials } = client(() => resolved({ status }));
      assert.equal(
        await credentials.markNeedsReconnect(
          "Bearer internal",
          "constellation",
        ),
        status,
      );
      assert.equal(
        calls[0]?.url,
        "http://accounts.invalid:8080/internal/connections/constellation/needs-reconnect",
      );
      assert.equal(calls[0]?.init.method, "POST");
      assert.deepEqual(calls[0]?.init.headers, {
        [SERVICE_TOKEN_HEADER]: "service-token",
        authorization: "Bearer internal",
      });
      assert.equal(calls[0]?.init.body, undefined);
    }
  });

  test("markNeedsReconnect: a refusal, a bad body or an unreachable accounts is 503 accounts_unavailable", async () => {
    for (const reply of [
      new Response(null, { status: 404 }),
      new Response(null, { status: 503 }),
      new Response(null, { status: 204 }),
      resolved({ status: "weird" }),
      resolved({}),
      new Response("not json"),
      new Error("connect ECONNREFUSED"),
    ]) {
      const { credentials } = client(() => reply);
      await assert.rejects(
        credentials.markNeedsReconnect("Bearer x", "constellation"),
        (e) => e instanceof HttpError && e.reason === "accounts_unavailable",
      );
    }
  });

  test("any failure is 503 accounts_unavailable, and no log line carries a secret or the cause", async () => {
    for (const reply of [
      new Error(`connect ECONNREFUSED ${SECRET}`),
      new Response(`{"leak":"${SECRET}"}`, { status: 500 }),
      new Response(`{"leak":"${SECRET}"}`, { status: 401 }),
      new Response("not json"),
      resolved({ nope: SECRET }),
    ]) {
      const { credentials } = client(() => reply);
      await assert.rejects(credentials.resolve("Bearer x"), (e) => {
        assert.ok(e instanceof HttpError);
        assert.equal(e.status, 503);
        assert.equal(e.reason, "accounts_unavailable");
        return true;
      });
    }
    assert.ok(!logs.join("\n").includes(SECRET));
  });
});
