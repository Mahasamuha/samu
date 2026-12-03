import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { findRoute, ROUTES } from "../src/routes.js";

/**
 * The strings of `CALLER_ROUTES.gateway` in accounts/src/auth.ts. Read from the source rather than imported: the
 * two units build separately, and this keeps a route added to one without the other from passing unnoticed.
 */
function accountsGatewayRoutes(): string[] {
  const source = readFileSync(
    new URL("../../../accounts/src/auth.ts", import.meta.url),
    "utf8",
  );
  const block = /gateway:\s*\[([\s\S]*?)\]/.exec(source)?.[1] ?? "";
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1] as string);
}

describe("route table", () => {
  test("every route forwarded to accounts is one accounts lets the gateway use", () => {
    const permitted = accountsGatewayRoutes();
    assert.ok(permitted.length > 0, "found accounts' gateway route list");
    const forwarded = ROUTES.filter((r) => r.target === "accounts");
    assert.ok(forwarded.length >= 3);
    for (const route of forwarded)
      assert.ok(permitted.includes(route.key), `${route.key} is not permitted`);
  });

  test("every write (PUT, POST, DELETE) to accounts is write-limited, and no read is", () => {
    for (const route of ROUTES.filter((r) => r.target === "accounts"))
      assert.equal(
        route.write === true,
        !route.key.startsWith("GET "),
        route.key,
      );
    assert.equal(ROUTES.find((r) => r.key === "POST /grants")?.write, true);
  });

  test("the connect routes: start goes to accounts with the write limiter and no body; finish is the same; client metadata is the gateway's own", () => {
    const start = findRoute("POST", "/connect/constellation/start");
    assert.equal(start?.target, "accounts");
    assert.equal(start?.write, true);
    assert.equal(start?.noBody, true);
    const finish = findRoute("POST", "/connect/constellation/finish");
    assert.equal(finish?.target, "accounts");
    assert.equal(finish?.write, true);
    assert.equal(finish?.noBody, undefined);
    assert.equal(
      findRoute("GET", "/oauth/client-metadata.json")?.target,
      "client_metadata",
    );
    for (const [method, path] of [
      ["GET", "/connect/constellation/start"],
      ["POST", "/connect/Constellation/start"],
      ["GET", "/connect/constellation/finish"],
      ["POST", "/connect/Constellation/finish"],
      ["POST", "/connect/callback"],
      ["GET", "/connect/callback"],
      ["POST", "/connect/start"],
      ["GET", "/connect/callback/"],
      ["POST", "/oauth/client-metadata.json"],
      ["GET", "/oauth/client-metadata"],
      ["GET", "/.well-known/oauth-protected-resource"],
    ] as const)
      assert.equal(findRoute(method, path), undefined, `${method} ${path}`);
  });

  test("the allowlist is exactly the documented routes", () => {
    assert.deepEqual([...ROUTES.map((r) => r.key)].sort(), [
      "DELETE /credentials/{connector}",
      "DELETE /grants/{grantId}",
      "GET /connectors",
      "GET /grants",
      "GET /oauth/client-metadata.json",
      "POST /connect/{connector}/finish",
      "POST /connect/{connector}/start",
      "POST /grants",
      "POST /mcp",
      "POST /v1/responses",
      "PUT /credentials/{connector}",
    ]);
  });

  test("matches by method and exact path, validating parameters", () => {
    assert.equal(findRoute("POST", "/v1/responses")?.target, "llm");
    assert.equal(findRoute("POST", "/mcp")?.target, "mcp");
    assert.equal(
      findRoute("PUT", "/credentials/pirate_weather")?.target,
      "accounts",
    );
    const grantId = "6f1c2d3e-0b9e-4a71-8d11-123456789abc";
    assert.equal(findRoute("GET", "/grants")?.target, "accounts");
    assert.equal(findRoute("POST", "/grants")?.target, "accounts");
    assert.equal(findRoute("DELETE", `/grants/${grantId}`)?.target, "accounts");
    assert.equal(findRoute("PUT", "/grants"), undefined);
    assert.equal(findRoute("DELETE", "/grants"), undefined);
    assert.equal(findRoute("GET", `/grants/${grantId}`), undefined);
    assert.equal(findRoute("DELETE", "/grants/not-a-uuid"), undefined);
    assert.equal(
      findRoute("DELETE", `/grants/${grantId.toUpperCase()}`),
      undefined,
    );
    assert.equal(findRoute("DELETE", `/grants/${grantId}/x`), undefined);
    assert.equal(findRoute("GET", "/v1/responses"), undefined);
    assert.equal(findRoute("PUT", "/credentials/Brave"), undefined);
    assert.equal(findRoute("PUT", "/credentials/a/b"), undefined);
    assert.equal(findRoute("DELETE", "//credentials/brave"), undefined);
    assert.equal(findRoute("GET", "/healthz"), undefined);
  });
});
