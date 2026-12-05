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
  assert.equal(c.filesMaxResults, 20);
  assert.equal(c.filesMaxDocuments, 5);
  assert.equal(c.filesMaxDocumentBytes, 16_384);
  assert.equal(c.summarizer, undefined);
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

const TOKEN = "s".repeat(32);

test("the summarizer is on only with SUMMARIZER_URL, and then needs a long enough token", () => {
  const on = loadConfig({
    ...minimal,
    SUMMARIZER_URL: "http://summarizer.invalid:8080/",
    SUMMARIZER_MCP_TOKEN: TOKEN,
  });
  assert.deepEqual(on.summarizer, {
    url: "http://summarizer.invalid:8080",
    token: TOKEN,
  });

  assert.throws(
    () =>
      loadConfig({ ...minimal, SUMMARIZER_URL: "http://summarizer.invalid" }),
    /SUMMARIZER_MCP_TOKEN is required/,
  );
  assert.throws(
    () =>
      loadConfig({
        ...minimal,
        SUMMARIZER_URL: "http://summarizer.invalid",
        SUMMARIZER_MCP_TOKEN: "short",
      }),
    (e) =>
      e instanceof ConfigError &&
      /at least 32 characters/.test(e.message) &&
      !e.message.includes("short"),
  );
  assert.throws(
    () => loadConfig({ ...minimal, SUMMARIZER_URL: "not a url" }),
    /SUMMARIZER_URL is not a valid URL/,
  );
});

test("without SUMMARIZER_URL the summarizer token is ignored, even a short one", () => {
  const c = loadConfig({ ...minimal, SUMMARIZER_MCP_TOKEN: "short" });
  assert.equal(c.summarizer, undefined);
  const empty = loadConfig({ ...minimal, SUMMARIZER_URL: "" });
  assert.equal(empty.summarizer, undefined);
});

test("files limits are read, and must be at least 1", () => {
  const c = loadConfig({
    ...minimal,
    FILES_MAX_RESULTS: "7",
    FILES_MAX_DOCUMENTS: "2",
    FILES_MAX_DOCUMENT_BYTES: "1000",
  });
  assert.equal(c.filesMaxResults, 7);
  assert.equal(c.filesMaxDocuments, 2);
  assert.equal(c.filesMaxDocumentBytes, 1000);
  for (const name of [
    "FILES_MAX_RESULTS",
    "FILES_MAX_DOCUMENTS",
    "FILES_MAX_DOCUMENT_BYTES",
  ])
    assert.throws(
      () => loadConfig({ ...minimal, [name]: "0" }),
      new RegExp(`${name} must be a positive integer`),
    );
});

test("FILES_MAX_RESULTS is at most 100: the service refuses to start above it", () => {
  assert.equal(
    loadConfig({ ...minimal, FILES_MAX_RESULTS: "100" }).filesMaxResults,
    100,
  );
  assert.throws(
    () => loadConfig({ ...minimal, FILES_MAX_RESULTS: "101" }),
    /FILES_MAX_RESULTS must be at most 100/,
  );
});
