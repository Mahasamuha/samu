import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { CALLER_ROUTES, callerMayUse, identifyCaller } from "../src/auth.js";

const tokens = { gateway: "g".repeat(40), mcp: "m".repeat(40) };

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

describe("route permissions", () => {
  test("the MCP caller gets only the resolve routes; the gateway none of them", () => {
    assert.ok(callerMayUse("mcp", "POST /internal/resolve"));
    assert.ok(!callerMayUse("mcp", "GET /internal/virtual-key"));
    assert.ok(!callerMayUse("mcp", "PUT /credentials/{connector}"));
    assert.ok(callerMayUse("gateway", "GET /internal/virtual-key"));
    assert.ok(!callerMayUse("gateway", "POST /internal/resolve"));
  });

  test("no route is shared between callers", () => {
    const shared = CALLER_ROUTES.gateway.filter((r) =>
      CALLER_ROUTES.mcp.includes(r),
    );
    assert.deepEqual(shared, []);
  });
});
