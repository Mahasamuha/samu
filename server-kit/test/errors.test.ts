import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, HttpError } from "../src/errors.js";

test("HttpError carries a status, message and optional headers", () => {
  const e = new HttpError(429, "Slow down", { "retry-after": "3" });
  assert.ok(e instanceof Error);
  assert.equal(e.name, "HttpError");
  assert.equal(e.status, 429);
  assert.equal(e.message, "Slow down");
  assert.deepEqual(e.headers, { "retry-after": "3" });
  assert.deepEqual(new HttpError(404, "Not found").headers, {});
});

test("HttpError derives a reason from the status unless one is given", () => {
  assert.equal(new HttpError(401, "x").reason, "unauthorized");
  assert.equal(new HttpError(404, "x").reason, "not_found");
  assert.equal(new HttpError(429, "x").reason, "rate_limited");
  assert.equal(new HttpError(413, "x").reason, "payload_too_large");
  assert.equal(new HttpError(400, "x").reason, "invalid_body");
  assert.equal(new HttpError(500, "x").reason, "internal_error");
  assert.equal(
    new HttpError(503, "x", {}, "accounts_unavailable").reason,
    "accounts_unavailable",
  );
});

test("a 503 has no default reason, and an unknown status falls back to internal_error", () => {
  assert.equal(new HttpError(503, "x").reason, "internal_error");
  assert.equal(new HttpError(503, "x", {}, "custom").reason, "custom");
  assert.equal(new HttpError(418, "x").reason, "internal_error");
});

test("ConfigError is a distinct Error type", () => {
  const e = new ConfigError("X is required");
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof HttpError));
  assert.equal(e.name, "ConfigError");
});
