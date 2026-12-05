import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { captureLogs } from "@samu/server-kit/testing";
import { summarizerVirtualKeys } from "../src/virtualKey.js";
import { initOf, urlOf } from "./helpers.js";

function setup(answer: () => Response) {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const keys = summarizerVirtualKeys({
    baseUrl: "http://accounts.invalid",
    serviceToken: "service-token",
    fetchFn: (input, init) => {
      seen.push({ url: urlOf(input), headers: initOf(init).headers });
      return Promise.resolve(answer());
    },
  });
  return { keys, seen };
}

// The cache itself is tested in server-kit; these check the summarizer's wiring.
describe("summarizerVirtualKeys", () => {
  test("asks accounts' summarizer route with both tokens", async () => {
    const { keys, seen } = setup(() =>
      Response.json({ virtualKey: "sk-bf-t" }),
    );
    assert.equal(await keys.get("a", "Bearer internal"), "sk-bf-t");
    assert.equal(
      seen[0]?.url,
      "http://accounts.invalid/internal/summarizer/virtual-key",
    );
    assert.equal(seen[0]?.headers["x-samu-service-token"], "service-token");
    assert.equal(seen[0]?.headers.authorization, "Bearer internal");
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

  test("other statuses don't log the not-enabled line", async () => {
    const logs = captureLogs();
    const { keys } = setup(() => new Response("{}", { status: 500 }));
    await assert.rejects(keys.get("a", "Bearer t"));
    assert.ok(!logs.some((l) => l.includes("summarizer_not_enabled")));
  });
});
