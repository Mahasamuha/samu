import assert from "node:assert/strict";
import { test } from "node:test";
import { matchRoute } from "../src/routes.js";

const routes = [
  { key: "GET /things" },
  { key: "PUT /things/{name}" },
  { key: "DELETE /things/{id}/parts/{part}" },
];
const patterns = { name: /^[a-z]+$/, id: /^\d+$/, part: /^[a-z]+$/ };

test("matches by method and exact path", () => {
  assert.equal(
    matchRoute("GET", "/things", routes, patterns)?.route.key,
    "GET /things",
  );
  assert.equal(matchRoute("POST", "/things", routes, patterns), undefined);
  assert.equal(matchRoute("GET", "/things/", routes, patterns), undefined);
  assert.equal(matchRoute("GET", "//things", routes, patterns), undefined);
});

test("captures parameters that fit their pattern", () => {
  assert.deepEqual(matchRoute("PUT", "/things/abc", routes, patterns)?.params, {
    name: "abc",
  });
  assert.deepEqual(
    matchRoute("DELETE", "/things/12/parts/x", routes, patterns)?.params,
    { id: "12", part: "x" },
  );
});

test("a parameter that doesn't fit, or has no pattern, is no match", () => {
  for (const [method, path] of [
    ["PUT", "/things/ABC"],
    ["PUT", "/things/"],
    ["PUT", "/things/a/b"],
    ["DELETE", "/things/x/parts/y"],
  ] as const)
    assert.equal(
      matchRoute(method, path, routes, patterns),
      undefined,
      `${method} ${path}`,
    );
  assert.equal(matchRoute("PUT", "/things/abc", routes, {}), undefined);
});
