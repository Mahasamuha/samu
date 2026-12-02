import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ENCRYPTED_TABLES,
  reencryptAll,
  type EncryptedTable,
  type ReencryptStore,
} from "../src/reencrypt.js";

function fakeStore(pending: Record<EncryptedTable, number>) {
  const left = { ...pending };
  const calls: Array<[string, number]> = [];
  const store: ReencryptStore = {
    reencryptBatch: (table, limit) => {
      calls.push([table, limit]);
      const n = Math.min(limit, left[table]);
      left[table] -= n;
      return Promise.resolve(n);
    },
    deleteStalePendingFlows: () => Promise.resolve(4),
  };
  return { store, left, calls };
}

describe("reencryptAll", () => {
  test("works through every table in batches until none is left, and returns counts only", async () => {
    const { store, left, calls } = fakeStore({
      ApiKeyCredentials: 250,
      OAuthConnections: 0,
      VirtualKeys: 100,
    });
    const counts = await reencryptAll(store, 100);
    assert.deepEqual(counts, {
      ApiKeyCredentials: 250,
      OAuthConnections: 0,
      VirtualKeys: 100,
      "OAuthPending (deleted)": 4,
    });
    assert.deepEqual(Object.values(left), [0, 0, 0]);
    // 250 rows take three batches (100, 100, 50); a table that fills a batch exactly needs one more look.
    assert.deepEqual(
      calls.filter(([t]) => t === "ApiKeyCredentials").length,
      3,
    );
    assert.deepEqual(calls.filter(([t]) => t === "VirtualKeys").length, 2);
    assert.deepEqual(
      [...new Set(calls.map(([t]) => t))],
      [...ENCRYPTED_TABLES],
    );
  });

  test("a rerun with nothing left changes nothing", async () => {
    const { store } = fakeStore({
      ApiKeyCredentials: 0,
      OAuthConnections: 0,
      VirtualKeys: 0,
    });
    const counts = await reencryptAll(store);
    assert.equal(
      counts.ApiKeyCredentials + counts.OAuthConnections + counts.VirtualKeys,
      0,
    );
  });

  test("a batch that can't be decrypted stops the run with its error", async () => {
    const store: ReencryptStore = {
      reencryptBatch: () => Promise.reject(new Error("unknown key version 1")),
      deleteStalePendingFlows: () => Promise.resolve(0),
    };
    await assert.rejects(reencryptAll(store), /unknown key version 1/);
  });
});
