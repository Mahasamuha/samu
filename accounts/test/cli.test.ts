import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { envOrPrompt, parseOptions } from "../src/cli/shared.js";

describe("parseOptions", () => {
  test("reads named options and ignores a leading --", () => {
    assert.deepEqual(parseOptions(["--sub", "abc"], ["sub"]), { sub: "abc" });
    assert.deepEqual(
      parseOptions(["--", "--id", "1", "--name", "A B"], ["id", "name"]),
      {
        id: "1",
        name: "A B",
      },
    );
  });

  test("missing options are undefined and unknown ones are refused", () => {
    assert.deepEqual(parseOptions([], ["sub"]), { sub: undefined });
    assert.throws(() => parseOptions(["--subb", "x"], ["sub"]));
  });
});

describe("envOrPrompt", () => {
  test("returns the env value", async () => {
    assert.equal(await envOrPrompt({ X: "v" }, "X", true), "v");
  });

  test("without a value or a terminal it fails naming the variable, not the value", async () => {
    if (process.stdin.isTTY) return;
    await assert.rejects(envOrPrompt({}, "SEED_X", true), /SEED_X is not set/);
  });
});
