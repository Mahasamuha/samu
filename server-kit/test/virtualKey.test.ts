import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";
import { HttpError } from "../src/errors.js";
import { VirtualKeyCache } from "../src/virtualKey.js";
import { silenceLogs } from "../src/testing/index.js";

afterEach(() => mock.restoreAll());

function setup(answer: () => Response, onStatus?: (status: number) => void) {
  const state = { calls: 0, time: 0 };
  const seen: Array<{
    url: string;
    headers: Record<string, string>;
  }> = [];
  const cache = new VirtualKeyCache({
    accounts: {
      baseUrl: "http://accounts.invalid",
      serviceToken: "service-token",
      fetchFn: (input, init) => {
        state.calls++;
        seen.push({
          url: input as string,
          headers: init?.headers as Record<string, string>,
        });
        return Promise.resolve(answer());
      },
    },
    path: "/internal/some-key",
    ttlMs: 60_000,
    now: () => state.time,
    onStatus,
  });
  return { cache, state, seen };
}

const keyResponse = () => Response.json({ virtualKey: "sk-bf-test" });

describe("VirtualKeyCache", () => {
  test("asks accounts at its path with the service token and the caller's authorization", async () => {
    const { cache, seen } = setup(keyResponse);
    assert.equal(await cache.get("a", "Bearer t"), "sk-bf-test");
    assert.equal(seen[0]?.url, "http://accounts.invalid/internal/some-key");
    assert.equal(seen[0]?.headers["x-samu-service-token"], "service-token");
    assert.equal(seen[0]?.headers.authorization, "Bearer t");
  });

  test("caches per subject for the ttl, then asks again", async () => {
    const { cache, state } = setup(keyResponse);
    await cache.get("a", "Bearer t");
    state.time = 59_999;
    await cache.get("a", "Bearer t");
    assert.equal(state.calls, 1);
    await cache.get("b", "Bearer t");
    assert.equal(state.calls, 2);
    state.time = 60_000;
    await cache.get("a", "Bearer t");
    assert.equal(state.calls, 3);
  });

  test("expired entries of other subjects are pruned on insert", async () => {
    const { cache, state } = setup(keyResponse);
    await cache.get("a", "Bearer t");
    await cache.get("b", "Bearer t");
    state.time = 61_000;
    await cache.get("c", "Bearer t");
    // Only "c" is left; "a" and "b" expired without being asked for again.
    assert.equal(cache["cache"].size, 1);
  });

  test("drop forgets one subject only", async () => {
    const { cache, state } = setup(keyResponse);
    await cache.get("a", "Bearer t");
    await cache.get("b", "Bearer t");
    cache.drop("a");
    await cache.get("a", "Bearer t");
    await cache.get("b", "Bearer t");
    assert.equal(state.calls, 3);
  });

  test("a 403 is no_model_access and evicts a cached key", async () => {
    let response = keyResponse();
    const { cache, state } = setup(() => response);
    await cache.get("a", "Bearer t");
    state.time = 61_000;
    response = new Response(null, { status: 403 });
    await assert.rejects(
      cache.get("a", "Bearer t"),
      (e) =>
        e instanceof HttpError &&
        e.status === 403 &&
        e.reason === "no_model_access",
    );
    assert.equal(cache["cache"].size, 0);
  });

  test("other failures and bad bodies are accounts_unavailable and are not cached", async () => {
    silenceLogs();
    for (const answer of [
      () => new Response("{}", { status: 401 }),
      () => new Response("{}", { status: 404 }),
      () => new Response("{}", { status: 500 }),
      () => Response.json({}),
      () => Response.json({ virtualKey: "" }),
      () => new Response("not json"),
    ]) {
      const { cache, state } = setup(answer);
      for (let i = 0; i < 2; i++)
        await assert.rejects(
          cache.get("a", "Bearer t"),
          (e) =>
            e instanceof HttpError &&
            e.status === 503 &&
            e.reason === "accounts_unavailable",
        );
      assert.equal(state.calls, 2);
    }
  });

  test("onStatus sees every accounts status, including the ones that fail", async () => {
    silenceLogs();
    const statuses: number[] = [];
    const { cache } = setup(
      () => new Response("{}", { status: 404 }),
      (status) => statuses.push(status),
    );
    await assert.rejects(cache.get("a", "Bearer t"));
    await assert.rejects(cache.get("a", "Bearer t"));
    assert.deepEqual(statuses, [404, 404]);
  });
});
