import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { silenceLogs } from "@samu/server-kit/testing";
import { Cleanup, type CleanupStore } from "../src/cleanup.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");

beforeEach(() => silenceLogs());
afterEach(() => mock.restoreAll());

describe("Cleanup", () => {
  test("deletes expired signing keys and spent pending flows as of the injected clock, and reports counts", async () => {
    const seen: Array<[string, number]> = [];
    const store: CleanupStore = {
      deleteExpiredSigningKeys: (now) => {
        seen.push(["keys", now.getTime()]);
        return Promise.resolve(2);
      },
      deleteSpentOAuthPending: (now) => {
        seen.push(["pending", now.getTime()]);
        return Promise.resolve(3);
      },
    };
    const result = await new Cleanup(store, { now: () => NOW }).run();
    assert.deepEqual(result, {
      signingKeys: 2,
      oauthPending: 3,
      providerKeys: 0,
    });
    assert.deepEqual(seen, [
      ["keys", NOW],
      ["pending", NOW],
    ]);
  });

  test("runs the provider key sweep after the database cleanup and counts what it deleted", async () => {
    const store: CleanupStore = {
      deleteExpiredSigningKeys: () => Promise.resolve(0),
      deleteSpentOAuthPending: () => Promise.resolve(0),
    };
    const result = await new Cleanup(store, {
      reconcileProviderKeys: () => Promise.resolve(2),
    }).run();
    assert.equal(result.providerKeys, 2);
  });

  test("start runs once at once and then on the interval; a failing run is logged and doesn't stop the next", async () => {
    let runs = 0;
    const store: CleanupStore = {
      deleteExpiredSigningKeys: () => {
        runs++;
        return runs === 1
          ? Promise.reject(new Error("db down"))
          : Promise.resolve(0);
      },
      deleteSpentOAuthPending: () => Promise.resolve(0),
    };
    const cleanup = new Cleanup(store, { intervalMs: 20 });
    cleanup.start();
    await new Promise((r) => setTimeout(r, 120));
    cleanup.stop();
    assert.ok(runs >= 3, `ran ${runs} times`);
  });
});
