import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  duration,
  httpsUrl,
  integer,
  list,
  positiveInteger,
  positiveNumber,
  required,
  requiredServiceToken,
  trimTrailingSlash,
  url,
} from "../src/config.js";
import { ConfigError } from "../src/errors.js";

describe("config readers", () => {
  test("required rejects unset and empty values, naming the variable", () => {
    assert.equal(required({ X: "v" }, "X"), "v");
    for (const env of [{}, { X: "" }])
      assert.throws(
        () => required(env, "X"),
        (e) => e instanceof ConfigError && e.message === "X is required",
      );
  });

  test("requiredServiceToken needs 32 characters and never prints the value", () => {
    const token = "t".repeat(32);
    assert.equal(requiredServiceToken({ X: token }, "X"), token);
    assert.throws(
      () => requiredServiceToken({}, "X"),
      (e) => e instanceof ConfigError && e.message === "X is required",
    );
    const short = "s".repeat(31);
    assert.throws(
      () => requiredServiceToken({ X: short }, "X"),
      (e) =>
        e instanceof ConfigError &&
        e.message === "X must be at least 32 characters" &&
        !e.message.includes(short),
    );
  });

  test("url must parse; httpsUrl must also be https", () => {
    assert.equal(url({ X: "http://a.invalid/p" }, "X"), "http://a.invalid/p");
    assert.throws(() => url({ X: "not a url" }, "X"), /X is not a valid URL/);
    assert.equal(
      httpsUrl({ X: "https://a.invalid/" }, "X"),
      "https://a.invalid/",
    );
    assert.throws(
      () => httpsUrl({ X: "http://a.invalid/" }, "X"),
      /X must be an https URL/,
    );
  });

  test("trimTrailingSlash drops every trailing slash and nothing else", () => {
    assert.equal(trimTrailingSlash("http://a.invalid///"), "http://a.invalid");
    assert.equal(
      trimTrailingSlash("http://a.invalid/p/q"),
      "http://a.invalid/p/q",
    );
  });

  test("integer takes non-negative whole numbers; unset or empty falls back", () => {
    assert.equal(integer({ X: "0" }, "X", 5), 0);
    assert.equal(integer({ X: "" }, "X", 5), 5);
    assert.equal(integer({}, "X", 5), 5);
    for (const bad of ["-1", "1.5", "abc"])
      assert.throws(
        () => integer({ X: bad }, "X", 5),
        /X must be a non-negative integer/,
      );
  });

  test("positiveInteger is at least 1; unset or empty falls back", () => {
    assert.equal(positiveInteger({ X: "1" }, "X", 5), 1);
    assert.equal(positiveInteger({ X: "" }, "X", 5), 5);
    assert.equal(positiveInteger({}, "X", 5), 5);
    assert.throws(
      () => positiveInteger({ X: "0" }, "X", 5),
      /X must be a positive integer/,
    );
    assert.throws(
      () => positiveInteger({ X: "1.5" }, "X", 5),
      /X must be a non-negative integer/,
    );
  });

  test("positiveNumber is required and greater than zero", () => {
    assert.equal(positiveNumber({ X: "2.5" }, "X"), 2.5);
    for (const bad of ["0", "-1", "abc", "Infinity"])
      assert.throws(
        () => positiveNumber({ X: bad }, "X"),
        /X must be a positive number/,
      );
    assert.throws(() => positiveNumber({}, "X"), /X is required/);
  });

  test("list splits on commas, trims, and needs at least one entry", () => {
    assert.deepEqual(list({ X: " a, b ,,c" }, "X"), ["a", "b", "c"]);
    assert.throws(() => list({ X: " , " }, "X"), /X must list at least one/);
  });

  test("duration accepts s, m, h, d and 0; anything else is an error", () => {
    assert.equal(duration({}, "X", "30m"), 1_800_000);
    assert.equal(duration({ X: "0" }, "X", "30m"), 0);
    assert.equal(duration({ X: "45s" }, "X", "30m"), 45_000);
    assert.equal(duration({ X: "2d" }, "X", "30m"), 172_800_000);
    for (const bad of ["24", "h", "1w", "-5m", "1.5h", "5 m"])
      assert.throws(
        () => duration({ X: bad }, "X", "30m"),
        /X must look like/,
        bad,
      );
  });
});
