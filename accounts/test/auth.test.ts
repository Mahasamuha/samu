import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { CALLER_ROUTES, callerMayUse, identifyCaller } from "../src/auth.js";

const tokens = {
  gateway: "g".repeat(40),
  mcp: "m".repeat(40),
  summarizer: "s".repeat(40),
};

function notFound(header: string | undefined) {
  assert.throws(
    () => identifyCaller(header, tokens),
    (e) =>
      e instanceof HttpError && e.status === 404 && e.reason === "not_found",
  );
}

describe("identifyCaller", () => {
  test("maps each token to its caller", () => {
    assert.equal(identifyCaller(tokens.gateway, tokens), "gateway");
    assert.equal(identifyCaller(tokens.mcp, tokens), "mcp");
    assert.equal(identifyCaller(tokens.summarizer, tokens), "summarizer");
  });

  test("rejects a wrong, missing, empty or differently sized token with a 404", () => {
    notFound("x".repeat(40));
    notFound(undefined);
    notFound("");
    notFound("g".repeat(39));
    notFound("g".repeat(41));
    notFound(`${tokens.gateway} `);
  });
});

describe("without a summarizer token", () => {
  const without = {
    gateway: tokens.gateway,
    mcp: tokens.mcp,
    summarizer: undefined,
  };

  test("the other callers still resolve, and nothing matches the summarizer", () => {
    assert.equal(identifyCaller(tokens.gateway, without), "gateway");
    assert.equal(identifyCaller(tokens.mcp, without), "mcp");
    for (const header of [tokens.summarizer, "", undefined, "undefined"])
      assert.throws(
        () => identifyCaller(header, without),
        (e) => e instanceof HttpError && e.status === 404,
      );
  });
});

describe("route permissions", () => {
  test("the MCP caller gets only the resolve routes; the gateway none of them", () => {
    assert.ok(callerMayUse("mcp", "POST /internal/resolve"));
    assert.ok(!callerMayUse("mcp", "GET /internal/virtual-key"));
    assert.ok(!callerMayUse("mcp", "PUT /credentials/{connector}"));
    assert.ok(callerMayUse("gateway", "GET /internal/virtual-key"));
    assert.ok(!callerMayUse("gateway", "POST /internal/resolve"));
  });

  test("the summarizer gets only its virtual-key route and the signing keys", () => {
    assert.deepEqual([...CALLER_ROUTES.summarizer].sort(), [
      "GET /internal/signing-keys",
      "GET /internal/summarizer/virtual-key",
    ]);
    assert.ok(!callerMayUse("summarizer", "GET /internal/virtual-key"));
    assert.ok(!callerMayUse("summarizer", "POST /internal/resolve"));
    assert.ok(!callerMayUse("gateway", "GET /internal/summarizer/virtual-key"));
    assert.ok(!callerMayUse("mcp", "GET /internal/summarizer/virtual-key"));
  });

  test("only the signing keys are shared between callers", () => {
    const callers = Object.keys(CALLER_ROUTES) as Array<
      keyof typeof CALLER_ROUTES
    >;
    for (const a of callers)
      for (const b of callers) {
        if (a >= b) continue;
        const shared = CALLER_ROUTES[a].filter((r) =>
          CALLER_ROUTES[b].includes(r),
        );
        assert.deepEqual(
          shared,
          a === "mcp" && b === "summarizer"
            ? ["GET /internal/signing-keys"]
            : [],
          `${a} and ${b}`,
        );
      }
  });
});
