import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { captureLogs, silenceLogs } from "@samu/server-kit/testing";
import { AccountsVirtualKeys } from "../src/virtualKey.js";
import { initOf, urlOf } from "./helpers.js";

function setup(answer: () => Response) {
  const state = { calls: 0, time: 0 };
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const keys = new AccountsVirtualKeys({
    baseUrl: "http://accounts.invalid",
    serviceToken: "service-token",
    fetchFn: (input, init) => {
      state.calls++;
      seen.push({
        url: urlOf(input),
        headers: initOf(init).headers,
      });
      return Promise.resolve(answer());
    },
    ttlMs: 60_000,
    now: () => state.time,
  });
  return { keys, state, seen };
}

const keyResponse = () => Response.json({ virtualKey: "sk-bf-test" });

describe("AccountsVirtualKeys", () => {
  test("asks accounts' summarizer route with both tokens", async () => {
    const { keys, seen } = setup(keyResponse);
    assert.equal(await keys.get("a", "Bearer internal"), "sk-bf-test");
    assert.equal(
      seen[0]?.url,
      "http://accounts.invalid/internal/summarizer/virtual-key",
    );
    assert.equal(seen[0]?.headers["x-samu-service-token"], "service-token");
    assert.equal(seen[0]?.headers.authorization, "Bearer internal");
  });

  test("caches per subject for the ttl, then asks again", async () => {
    const { keys, state } = setup(keyResponse);
    await keys.get("a", "Bearer t");
    state.time = 59_999;
    await keys.get("a", "Bearer t");
    assert.equal(state.calls, 1);
    await keys.get("b", "Bearer t");
    assert.equal(state.calls, 2);
    state.time = 60_000;
    await keys.get("a", "Bearer t");
    assert.equal(state.calls, 3);
  });

  test("drop forgets the cached key", async () => {
    const { keys, state } = setup(keyResponse);
    await keys.get("a", "Bearer t");
    keys.drop("a");
    await keys.get("a", "Bearer t");
    assert.equal(state.calls, 2);
  });

  test("a 403 is no_model_access and is not cached", async () => {
    const { keys, state } = setup(() => new Response("{}", { status: 403 }));
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        keys.get("a", "Bearer t"),
        (e) =>
          e instanceof HttpError &&
          e.status === 403 &&
          e.reason === "no_model_access",
      );
    assert.equal(state.calls, 2);
  });

  test("any other failure or a malformed answer is 503 accounts_unavailable", async () => {
    silenceLogs();
    for (const answer of [
      () => new Response("{}", { status: 401 }),
      () => new Response("{}", { status: 500 }),
      () => Response.json({}),
      () => Response.json({ virtualKey: "" }),
      () => new Response("not json"),
    ]) {
      const { keys } = setup(answer);
      await assert.rejects(
        keys.get("a", "Bearer t"),
        (e) =>
          e instanceof HttpError &&
          e.status === 503 &&
          e.reason === "accounts_unavailable",
      );
    }
  });

  test("a 404 from accounts is 503 accounts_unavailable, logged once per process", async () => {
    const logs = captureLogs();
    const { keys } = setup(() => new Response("{}", { status: 404 }));
    for (let i = 0; i < 3; i++)
      await assert.rejects(
        keys.get("a", "Bearer t"),
        (e) =>
          e instanceof HttpError &&
          e.status === 503 &&
          e.reason === "accounts_unavailable",
      );
    const notEnabled = logs.filter((line) =>
      line.includes("summarizer_not_enabled_at_accounts"),
    );
    assert.equal(notEnabled.length, 1);
  });
});
