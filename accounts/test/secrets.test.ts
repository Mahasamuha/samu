import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { readSecretFile } from "../src/secrets.js";

describe("readSecretFile", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "accounts-secrets-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function file(name: string, content: string): Promise<string> {
    const p = path.join(dir, name);
    await writeFile(p, content);
    return p;
  }

  test("drops one trailing line break and keeps the rest", async () => {
    assert.equal(await readSecretFile(await file("lf", "s3cret\n")), "s3cret");
    assert.equal(
      await readSecretFile(await file("crlf", "s3cret\r\n")),
      "s3cret",
    );
    assert.equal(
      await readSecretFile(await file("none", " s3 cret")),
      " s3 cret",
    );
  });

  test("rejects an empty or missing file", async () => {
    await assert.rejects(readSecretFile(await file("empty", "\n")), /is empty/);
    await assert.rejects(readSecretFile(path.join(dir, "missing")));
  });
});
