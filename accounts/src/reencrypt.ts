/** Tables with a sealed column that `keys:reencrypt` rewrites. */
export const ENCRYPTED_TABLES = [
  "ApiKeyCredentials",
  "OAuthConnections",
  "VirtualKeys",
] as const;
export type EncryptedTable = (typeof ENCRYPTED_TABLES)[number];

export interface ReencryptStore {
  /**
   * Re-encrypts up to `limit` rows of the table that are still on a key version older than the current one, in one
   * transaction, and returns how many it changed. Fails without changing the batch if a row can't be decrypted.
   */
  reencryptBatch(table: EncryptedTable, limit: number): Promise<number>;
  /**
   * Deletes pending OAuth flows sealed with an older key and returns how many. They live ten minutes and are
   * single-use, so a flow caught by a rotation just has to be started again; re-encrypting them isn't worth it.
   */
  deleteStalePendingFlows(): Promise<number>;
}

/**
 * Moves every sealed value onto the current master key, a batch at a time, so the previous key can be removed
 * from the environment afterwards. Idempotent: rerunning finds nothing left. Returns row counts per table only.
 */
export async function reencryptAll(
  store: ReencryptStore,
  batchSize = 100,
): Promise<Record<EncryptedTable | "OAuthPending (deleted)", number>> {
  const counts = {
    ApiKeyCredentials: 0,
    OAuthConnections: 0,
    VirtualKeys: 0,
    "OAuthPending (deleted)": 0,
  };
  for (const table of ENCRYPTED_TABLES)
    for (;;) {
      const changed = await store.reencryptBatch(table, batchSize);
      counts[table] += changed;
      if (changed < batchSize) break;
    }
  counts["OAuthPending (deleted)"] = await store.deleteStalePendingFlows();
  return counts;
}
