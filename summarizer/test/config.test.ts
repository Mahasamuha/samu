import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.js";

const ENV = {
  ACCOUNTS_URL: "http://accounts.invalid/",
  ACCOUNTS_SUMMARIZER_TOKEN: "a",
  SUMMARIZER_MCP_TOKEN: "m",
  UPSTREAM_URL: "http://filter.invalid:8080/",
  SUMMARIZER_MODEL: "model-x",
};

test("loads the required variables, trims base URLs and applies the defaults", () => {
  const config = loadConfig(ENV);
  assert.equal(config.accountsUrl, "http://accounts.invalid");
  assert.equal(config.upstreamUrl, "http://filter.invalid:8080");
  assert.equal(config.model, "model-x");
  assert.equal(config.port, 8080);
  assert.equal(config.maxDocuments, 5);
  assert.equal(config.maxInputBytes, 98_304);
  assert.equal(config.maxOutputTokens, 600);
});

test("each required variable is required", () => {
  for (const name of Object.keys(ENV)) {
    const env: Record<string, string> = { ...ENV };
    delete env[name];
    assert.throws(() => loadConfig(env), new RegExp(`${name} is required`));
  }
});

test("limits are overridable and must be positive integers", () => {
  const config = loadConfig({
    ...ENV,
    SUMMARIZER_MAX_DOCUMENTS: "2",
    SUMMARIZER_MAX_INPUT_BYTES: "500",
    SUMMARIZER_MAX_OUTPUT_TOKENS: "50",
  });
  assert.deepEqual(
    [config.maxDocuments, config.maxInputBytes, config.maxOutputTokens],
    [2, 500, 50],
  );
  for (const name of [
    "SUMMARIZER_MAX_DOCUMENTS",
    "SUMMARIZER_MAX_INPUT_BYTES",
    "SUMMARIZER_MAX_OUTPUT_TOKENS",
  ]) {
    assert.throws(() => loadConfig({ ...ENV, [name]: "0" }), /positive/);
    assert.throws(() => loadConfig({ ...ENV, [name]: "x" }), /non-negative/);
  }
});
