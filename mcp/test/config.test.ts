import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError } from "@samu/server-kit";
import { loadConfig } from "../src/config.js";

const minimal = {
  ACCOUNTS_URL: "http://accounts.invalid:8080/",
  ACCOUNTS_MCP_TOKEN: "t",
};

test("defaults apply when only the accounts settings are set", () => {
  const c = loadConfig(minimal);
  assert.equal(c.version, "dev");
  assert.equal(c.port, 8080);
  assert.equal(c.accountsUrl, "http://accounts.invalid:8080");
  assert.equal(c.accountsMcpToken, "t");
  assert.equal(c.searchCountry, "us");
  assert.equal(c.searchMaxChars, 24_000);
  assert.equal(c.searchMaxPages, 8);
  assert.equal(c.weatherUnits, "us");
  assert.equal(c.maxBodyBytes, 64 * 1024);
});

test("ACCOUNTS_URL and ACCOUNTS_MCP_TOKEN are required", () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(
    () => loadConfig({ ACCOUNTS_URL: minimal.ACCOUNTS_URL }),
    /ACCOUNTS_MCP_TOKEN is required/,
  );
  assert.throws(
    () => loadConfig({ ACCOUNTS_MCP_TOKEN: "t" }),
    /ACCOUNTS_URL is required/,
  );
  assert.throws(
    () => loadConfig({ ...minimal, ACCOUNTS_URL: "not a url" }),
    /ACCOUNTS_URL is not a valid URL/,
  );
});

test("provider keys are not configuration any more: they come from accounts only", () => {
  const c = loadConfig({
    ...minimal,
    BRAVE_API_KEY: "k",
    PIRATE_WEATHER_API_KEY: "k",
    PLEX_TOKEN: "k",
    PLEX_URL: "https://127.0.0.1:32400",
  });
  assert.equal(JSON.stringify(c).includes('"k"'), false);
  assert.deepEqual(
    Object.keys(c).filter((key) => /brave|pirate|plex/i.test(key)),
    [],
  );
});

test("optional values are read, and empty strings count as unset", () => {
  const c = loadConfig({
    ...minimal,
    SAMU_VERSION: "1.2.3",
    PORT: "9000",
    SEARCH_COUNTRY: "gb",
  });
  assert.equal(c.version, "1.2.3");
  assert.equal(c.port, 9000);
  assert.equal(c.searchCountry, "gb");

  const empty = loadConfig({ ...minimal, PORT: "", WEATHER_UNITS: "" });
  assert.equal(empty.port, 8080);
  assert.equal(empty.weatherUnits, "us");
});

test("WEATHER_UNITS accepts us, si, ca, uk only", () => {
  for (const u of ["us", "si", "ca", "uk"])
    assert.equal(loadConfig({ ...minimal, WEATHER_UNITS: u }).weatherUnits, u);
  assert.throws(
    () => loadConfig({ ...minimal, WEATHER_UNITS: "metric" }),
    /WEATHER_UNITS must be us, si, ca or uk/,
  );
});

test("integer settings must be non-negative integers", () => {
  assert.equal(
    loadConfig({ ...minimal, SEARCH_MAX_PAGES: "0" }).searchMaxPages,
    0,
  );
  for (const bad of ["-1", "1.5", "abc"]) {
    assert.throws(
      () => loadConfig({ ...minimal, PORT: bad }),
      /PORT must be a non-negative integer/,
      bad,
    );
  }
  assert.throws(
    () => loadConfig({ ...minimal, MAX_BODY_BYTES: "1e400" }),
    ConfigError,
  );
});
