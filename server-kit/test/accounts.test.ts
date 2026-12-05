import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
  accountsUnavailable,
  describeFetchError,
  requestAccounts,
  SERVICE_TOKEN_HEADER,
  tokenMatches,
} from "../src/accounts.js";
import { HttpError } from "../src/errors.js";
import { CONNECTOR_ID_PATTERN, UUID_PATTERN } from "../src/routes.js";
import { captureLogs } from "../src/testing/index.js";

let logs: string[];
beforeEach(() => {
  logs = captureLogs();
});
afterEach(() => mock.restoreAll());

describe("tokenMatches", () => {
  test("matches only the exact token", () => {
    const token = "t".repeat(40);
    assert.equal(tokenMatches(token, token), true);
    assert.equal(tokenMatches("t".repeat(39), token), false);
    assert.equal(tokenMatches("t".repeat(41), token), false);
    assert.equal(tokenMatches(`${token} `, token), false);
    assert.equal(tokenMatches("T".repeat(40), token), false);
    assert.equal(tokenMatches("", token), false);
  });

  test("a missing header never matches, not even an empty expected token", () => {
    assert.equal(tokenMatches(undefined, "t".repeat(40)), false);
    assert.equal(tokenMatches(undefined, ""), false);
  });

  test("handles non-ASCII tokens", () => {
    assert.equal(tokenMatches("t\u00e9", "t\u00e9"), true);
    assert.equal(tokenMatches("t\u00e9", "te"), false);
  });
});

describe("describeFetchError", () => {
  test("is the error name plus the cause's code, never the message", () => {
    const e = new TypeError("fetch failed: http://host.invalid/secret", {
      cause: { code: "ECONNREFUSED" },
    });
    assert.equal(describeFetchError(e), "TypeError ECONNREFUSED");
    assert.equal(describeFetchError(new Error("http://host.invalid")), "Error");
    assert.equal(describeFetchError("http://host.invalid"), "unknown error");
  });
});

describe("requestAccounts", () => {
  function setup(answer: () => Response | Error) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      const reply = answer();
      return reply instanceof Error
        ? Promise.reject(reply)
        : Promise.resolve(reply);
    }) as unknown as typeof fetch;
    return {
      calls,
      options: {
        baseUrl: "http://accounts.invalid",
        serviceToken: "service-token",
        fetchFn,
      },
    };
  }

  test("sends the service token, the caller's authorization and a JSON body, with a timeout", async () => {
    const { calls, options } = setup(() => new Response("{}"));
    await requestAccounts(options, "POST", "/internal/resolve", {
      authorization: "Bearer t",
      body: { a: 1 },
    });
    assert.equal(calls[0]?.url, "http://accounts.invalid/internal/resolve");
    assert.equal(calls[0]?.init.method, "POST");
    assert.deepEqual(calls[0]?.init.headers, {
      [SERVICE_TOKEN_HEADER]: "service-token",
      authorization: "Bearer t",
      "content-type": "application/json",
    });
    assert.equal(calls[0]?.init.body, '{"a":1}');
    assert.ok(calls[0]?.init.signal instanceof AbortSignal);
  });

  test("a request without body or authorization sends only the service token", async () => {
    const { calls, options } = setup(() => new Response("{}"));
    await requestAccounts(options, "GET", "/connectors");
    assert.deepEqual(calls[0]?.init.headers, {
      [SERVICE_TOKEN_HEADER]: "service-token",
    });
    assert.equal(calls[0]?.init.body, undefined);
  });

  test("a network failure is 503 accounts_unavailable, logged by name and code only", async () => {
    const { options } = setup(
      () =>
        new TypeError("fetch failed: http://accounts.invalid", {
          cause: { code: "ECONNREFUSED" },
        }),
    );
    await assert.rejects(
      requestAccounts(options, "GET", "/x"),
      (e) =>
        e instanceof HttpError &&
        e.status === 503 &&
        e.reason === "accounts_unavailable",
    );
    assert.match(logs.join("\n"), /accounts_unreachable.*ECONNREFUSED/);
    assert.ok(!logs.join("\n").includes("accounts.invalid"));
  });

  test("a status is the caller's to interpret", async () => {
    const { options } = setup(() => new Response(null, { status: 500 }));
    assert.equal((await requestAccounts(options, "GET", "/x")).status, 500);
  });
});

test("accountsUnavailable is 503 accounts_unavailable", () => {
  const e = accountsUnavailable();
  assert.equal(e.status, 503);
  assert.equal(e.reason, "accounts_unavailable");
});

test("the id patterns", () => {
  assert.ok(UUID_PATTERN.test("5ce35ea1-c23f-416f-9cd4-697c2d61b7b9"));
  assert.ok(!UUID_PATTERN.test("5CE35EA1-c23f-416f-9cd4-697c2d61b7b9"));
  assert.ok(CONNECTOR_ID_PATTERN.test("pirate_weather"));
  assert.ok(!CONNECTOR_ID_PATTERN.test("Brave"));
  assert.ok(!CONNECTOR_ID_PATTERN.test("a".repeat(33)));
});
