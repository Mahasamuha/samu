import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { AccountsClient } from "../src/accountsClient.js";
import { VirtualKeyResolver } from "../src/virtualKey.js";

function setup(answer: () => Response) {
  const state = { calls: 0, time: 0 };
  const resolver = new VirtualKeyResolver({
    accounts: new AccountsClient({
      baseUrl: "http://accounts.invalid",
      serviceToken: "service-token",
      fetchFn: () => {
        state.calls++;
        return Promise.resolve(answer());
      },
    }),
    ttlMs: 60_000,
    now: () => state.time,
  });
  return { resolver, state };
}

const keyResponse = () => Response.json({ virtualKey: "sk-bf-test" });

describe("VirtualKeyResolver", () => {
  test("caches for the ttl, then asks again", async () => {
    const { resolver, state } = setup(keyResponse);
    assert.equal(await resolver.get("a", "Bearer t"), "sk-bf-test");
    state.time = 59_999;
    await resolver.get("a", "Bearer t");
    assert.equal(state.calls, 1);
    state.time = 60_000;
    await resolver.get("a", "Bearer t");
    assert.equal(state.calls, 2);
  });

  test("expired entries of other subjects are pruned on insert", async () => {
    const { resolver, state } = setup(keyResponse);
    await resolver.get("a", "Bearer t");
    await resolver.get("b", "Bearer t");
    state.time = 61_000;
    await resolver.get("c", "Bearer t");
    // Only "c" is left; "a" and "b" expired without being asked for again.
    assert.equal(resolver["cache"].size, 1);
  });

  test("drop forgets one subject only", async () => {
    const { resolver, state } = setup(keyResponse);
    await resolver.get("a", "Bearer t");
    await resolver.get("b", "Bearer t");
    resolver.drop("a");
    await resolver.get("a", "Bearer t");
    await resolver.get("b", "Bearer t");
    assert.equal(state.calls, 3);
  });

  test("a 403 is no_model_access and evicts a cached key", async () => {
    let response = keyResponse();
    const { resolver, state } = setup(() => response);
    await resolver.get("a", "Bearer t");
    state.time = 61_000;
    response = new Response(null, { status: 403 });
    await assert.rejects(
      resolver.get("a", "Bearer t"),
      (e) =>
        e instanceof HttpError &&
        e.status === 403 &&
        e.reason === "no_model_access",
    );
  });

  test("other failures are accounts_unavailable and are not cached", async () => {
    const { resolver, state } = setup(
      () => new Response(null, { status: 500 }),
    );
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        resolver.get("a", "Bearer t"),
        (e) =>
          e instanceof HttpError &&
          e.status === 503 &&
          e.reason === "accounts_unavailable",
      );
    assert.equal(state.calls, 2);
  });
});
