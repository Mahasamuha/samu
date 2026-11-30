import assert from "node:assert/strict";
import { test } from "node:test";
import { log } from "../src/log.js";

test("log writes one JSON line with a timestamp and the event", (t) => {
  const lines: Array<Record<string, unknown>> = [];
  t.mock.method(
    console,
    "log",
    (line: string) =>
      void lines.push(JSON.parse(line) as Record<string, unknown>),
  );
  log("something", { a: 1 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.event, "something");
  assert.equal(lines[0]?.a, 1);
  assert.ok(!Number.isNaN(Date.parse(String(lines[0]?.time))));
});
