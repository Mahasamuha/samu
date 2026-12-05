import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loadConfig } from "../src/config.js";
import { ConfigError } from "@samu/server-kit";

const KEY = Buffer.alloc(32, 1).toString("base64");
const OLD_KEY = Buffer.alloc(32, 2).toString("base64");

function validEnv(overrides: Record<string, string | undefined> = {}) {
  const env: NodeJS.ProcessEnv = {
    DATABASE_HOST: "db.invalid",
    DATABASE_USER: "accounts",
    DATABASE_NAME: "accounts",
    DATABASE_PASSWORD_FILE: "/run/secrets/postgres-password",
    ACCOUNTS_MASTER_KEY: KEY,
    ACCOUNTS_MASTER_KEY_VERSION: "1",
    ACCOUNTS_GATEWAY_TOKEN: "g".repeat(32),
    ACCOUNTS_MCP_TOKEN: "m".repeat(32),
    ACCOUNTS_SUMMARIZER_TOKEN: "z".repeat(32),
    ISSUER_URL: "https://idp.example.invalid/application/o/samu/",
    AUDIENCE: "samu-test",
    PUBLIC_BASE_URL: "https://gateway.example.invalid/",
    BIFROST_ADMIN_URL: "http://bifrost.invalid:8080/",
    BIFROST_ADMIN_USER: "admin",
    BIFROST_ADMIN_PASSWORD: "admin-password-placeholder",
    DEFAULT_BUDGET_USD: "25",
    DEFAULT_BUDGET_RESET: "1M",
    ALLOWED_MODELS: "model-a, model-b",
    ...overrides,
  };
  for (const [k, v] of Object.entries(overrides))
    if (v === undefined) delete env[k];
  return env;
}

function rejects(
  overrides: Record<string, string | undefined>,
  message: RegExp,
) {
  assert.throws(
    () => loadConfig(validEnv(overrides)),
    (e) => e instanceof ConfigError && message.test(e.message),
  );
}

describe("loadConfig", () => {
  test("accepts a complete environment and normalizes values", () => {
    const config = loadConfig(validEnv());
    assert.equal(config.port, 8080);
    assert.deepEqual(config.database, {
      host: "db.invalid",
      port: 5432,
      user: "accounts",
      name: "accounts",
      passwordFile: "/run/secrets/postgres-password",
      poolMax: 10,
    });
    assert.equal(config.masterKey.version, 1);
    assert.equal(config.masterKey.key.length, 32);
    assert.equal(config.previousMasterKey, undefined);
    assert.equal(config.jwksUrl, undefined);
    assert.equal(config.constellationMcpUrl, undefined);
    assert.equal(config.publicBaseUrl, "https://gateway.example.invalid");
    assert.equal(config.bifrostAdminUrl, "http://bifrost.invalid:8080");
    assert.equal(config.bifrostAdminUser, "admin");
    assert.equal(config.bifrostAdminPassword, "admin-password-placeholder");
    assert.equal(config.defaultBudgetUsd, 25);
    assert.deepEqual(config.allowedModels, ["model-a", "model-b"]);
  });

  test("reads the optional values", () => {
    const config = loadConfig(
      validEnv({
        JWKS_URL: "https://idp.example.invalid/jwks/",
        CONSTELLATION_MCP_URL: "https://constellation.invalid/mcp/",
        ACCOUNTS_MASTER_KEY_VERSION: "2",
        ACCOUNTS_MASTER_KEY_PREVIOUS: OLD_KEY,
        DATABASE_POOL_MAX: "4",
      }),
    );
    assert.equal(config.database.poolMax, 4);
    assert.equal(config.jwksUrl, "https://idp.example.invalid/jwks/");
    assert.equal(
      config.constellationMcpUrl,
      "https://constellation.invalid/mcp",
    );
    assert.equal(config.masterKey.version, 2);
    assert.equal(config.previousMasterKey?.version, 1);
    assert.deepEqual(config.previousMasterKey?.key, Buffer.alloc(32, 2));
  });

  test("requires each mandatory variable", () => {
    for (const name of [
      "DATABASE_HOST",
      "DATABASE_USER",
      "DATABASE_NAME",
      "DATABASE_PASSWORD_FILE",
      "ACCOUNTS_MASTER_KEY",
      "ACCOUNTS_MASTER_KEY_VERSION",
      "ACCOUNTS_GATEWAY_TOKEN",
      "ACCOUNTS_MCP_TOKEN",
      "ISSUER_URL",
      "AUDIENCE",
      "PUBLIC_BASE_URL",
      "BIFROST_ADMIN_URL",
      "BIFROST_ADMIN_USER",
      "BIFROST_ADMIN_PASSWORD",
      "DEFAULT_BUDGET_USD",
      "DEFAULT_BUDGET_RESET",
      "ALLOWED_MODELS",
    ])
      rejects({ [name]: undefined }, new RegExp(`${name} is required`));
  });

  test("master key must be base64 of exactly 32 bytes", () => {
    rejects(
      { ACCOUNTS_MASTER_KEY: Buffer.alloc(16).toString("base64") },
      /32 bytes/,
    );
    rejects(
      { ACCOUNTS_MASTER_KEY: Buffer.alloc(33).toString("base64") },
      /32 bytes/,
    );
    rejects({ ACCOUNTS_MASTER_KEY: "not base64 !!" }, /32 bytes/);
    rejects(
      {
        ACCOUNTS_MASTER_KEY_VERSION: "2",
        ACCOUNTS_MASTER_KEY_PREVIOUS: "short",
      },
      /ACCOUNTS_MASTER_KEY_PREVIOUS must be base64/,
    );
  });

  test("key version must be a positive integer", () => {
    for (const v of ["0", "-1", "1.5", "abc"])
      rejects({ ACCOUNTS_MASTER_KEY_VERSION: v }, /positive integer/);
  });

  test("a previous key needs a current version of at least 2", () => {
    rejects({ ACCOUNTS_MASTER_KEY_PREVIOUS: OLD_KEY }, /at least 2/);
  });

  test("service tokens must be at least 32 characters", () => {
    rejects(
      { ACCOUNTS_GATEWAY_TOKEN: "short" },
      /ACCOUNTS_GATEWAY_TOKEN must be at least 32/,
    );
    rejects(
      { ACCOUNTS_MCP_TOKEN: "x".repeat(31) },
      /ACCOUNTS_MCP_TOKEN must be at least 32/,
    );
    rejects(
      { ACCOUNTS_SUMMARIZER_TOKEN: "x".repeat(31) },
      /ACCOUNTS_SUMMARIZER_TOKEN must be at least 32/,
    );
  });

  test("the summarizer token is optional; unset or empty leaves the caller out", () => {
    for (const value of [undefined, ""]) {
      const config = loadConfig(validEnv({ ACCOUNTS_SUMMARIZER_TOKEN: value }));
      assert.equal(config.serviceTokens.summarizer, undefined);
    }
    assert.equal(
      loadConfig(validEnv()).serviceTokens.summarizer,
      "z".repeat(32),
    );
  });

  test("service tokens must differ", () => {
    rejects(
      {
        ACCOUNTS_GATEWAY_TOKEN: "s".repeat(32),
        ACCOUNTS_MCP_TOKEN: "s".repeat(32),
      },
      /must differ/,
    );
    rejects(
      {
        ACCOUNTS_MCP_TOKEN: "s".repeat(32),
        ACCOUNTS_SUMMARIZER_TOKEN: "s".repeat(32),
      },
      /must differ/,
    );
    // The message names only the tokens that are set, never a value.
    rejects(
      {
        ACCOUNTS_GATEWAY_TOKEN: "s".repeat(32),
        ACCOUNTS_MCP_TOKEN: "s".repeat(32),
        ACCOUNTS_SUMMARIZER_TOKEN: undefined,
      },
      /^ACCOUNTS_GATEWAY_TOKEN and ACCOUNTS_MCP_TOKEN must differ$/,
    );
    rejects(
      {
        ACCOUNTS_GATEWAY_TOKEN: "s".repeat(32),
        ACCOUNTS_SUMMARIZER_TOKEN: "s".repeat(32),
      },
      /must differ/,
    );
  });

  test("budget must be a positive number", () => {
    for (const v of ["0", "-5", "abc", "Infinity"])
      rejects({ DEFAULT_BUDGET_USD: v }, /positive number/);
  });

  test("model list must not be empty", () => {
    rejects({ ALLOWED_MODELS: " , ," }, /at least one/);
  });

  test("the pool size must be a positive integer", () => {
    for (const v of ["0", "-1", "1.5", "abc"])
      rejects({ DATABASE_POOL_MAX: v }, /DATABASE_POOL_MAX must be a/);
  });

  test("issuer, JWKS, public base and Constellation URLs must be https; URLs must parse", () => {
    rejects({ ISSUER_URL: "http://idp.example.invalid/" }, /https/);
    rejects(
      { JWKS_URL: "http://idp.example.invalid/jwks/" },
      /JWKS_URL.*https/,
    );
    rejects(
      { PUBLIC_BASE_URL: "http://gateway.example.invalid/" },
      /PUBLIC_BASE_URL must be an https URL/,
    );
    rejects(
      { CONSTELLATION_MCP_URL: "http://constellation.invalid/mcp" },
      /CONSTELLATION_MCP_URL must be an https URL/,
    );
    rejects({ PUBLIC_BASE_URL: "nope" }, /not a valid URL/);
    rejects({ PORT: "-1" }, /non-negative integer/);
  });
});
