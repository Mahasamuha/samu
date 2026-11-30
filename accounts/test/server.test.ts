import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createHandler } from "../src/server.js";
import { listen, type LocalServer } from "./helpers.js";

describe("server", () => {
  let dbUp = false;
  let local: LocalServer;
  const get = (path: string, method = "GET") =>
    fetch(`${local.url}${path}`, { method });

  before(async () => {
    local = await listen(
      (req, res) =>
        void createHandler({
          config: { version: "1.2.3" },
          dbHealthy: () => Promise.resolve(dbUp),
        })(req, res),
    );
  });
  after(() => local.close());

  test("healthz answers 200 with the database down", async () => {
    dbUp = false;
    const res = await get("/healthz");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      status: "ok",
      version: "1.2.3",
      db: "unavailable",
    });
  });

  test("healthz reports the database once it is up", async () => {
    dbUp = true;
    const res = await get("/healthz");
    assert.deepEqual(await res.json(), {
      status: "ok",
      version: "1.2.3",
      db: "ok",
    });
  });

  test("unknown routes get the 404 envelope", async () => {
    for (const [path, method] of [
      ["/", "GET"],
      ["/connectors", "GET"],
      ["/healthz", "POST"],
      ["//healthz", "GET"],
    ] as const) {
      const res = await get(path, method);
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal(res.headers.get("content-type"), "application/json");
      assert.deepEqual(await res.json(), {
        error: { message: "Not found", code: 404, reason: "not_found" },
      });
    }
  });
});
