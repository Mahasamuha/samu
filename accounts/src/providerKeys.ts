import { log, UUID_PATTERN } from "@samu/server-kit";
import type { BifrostAdmin } from "./bifrost.js";

/** Provider keys accounts creates are named `anthropic-<credential id>`; nothing else is ever touched. */
const OWNED_KEY = new RegExp(`^anthropic-${UUID_PATTERN.source.slice(1, -1)}$`);

/** What the sweep reads from the database. */
export interface ProviderKeyStore {
  /** Every Bifrost provider key id some credential row points at. */
  knownProviderKeyIds(): Promise<Set<string>>;
  /** Principals whose virtual key is pinned to the provider key. */
  principalsPinnedTo(providerKeyId: string): Promise<string[]>;
}

export interface ProviderKeySweepDeps {
  bifrost: Pick<BifrostAdmin, "listProviderKeyIds" | "deleteProviderKey">;
  store: ProviderKeyStore;
  virtualKeys: { repin(principalIds: readonly string[]): Promise<void> };
  /**
   * How long a key must stay unknown to the database before it is deleted. A credential write creates the Bifrost
   * key before its transaction commits, so a key seen at that moment is not an orphan. The wait must outlast the
   * longest such transaction: a write's Bifrost calls (10 s timeout each, a few of them) plus the time it
   * may queue for the principal's lock. Default 30 s.
   */
  settleMs?: number;
}

/**
 * Deletes Bifrost provider keys that no credential row points at any more: what is left when a credential was
 * deleted but re-pinning or the Bifrost delete then failed, so a removed Anthropic key's value doesn't stay in
 * Bifrost. Virtual keys pinned to such a key are re-pinned or deactivated first (a virtual key left with no key
 * fails with 400, not 403). Only keys named like accounts' own are considered, so the old config-defined key
 * and anything made by hand are left alone.
 */
export class ProviderKeySweep {
  constructor(private readonly deps: ProviderKeySweepDeps) {}

  /** @returns how many orphaned provider keys were deleted. */
  async run(): Promise<number> {
    const { bifrost, store, virtualKeys } = this.deps;
    const known = await store.knownProviderKeyIds();
    const suspects = (await bifrost.listProviderKeyIds()).filter(
      (id) => OWNED_KEY.test(id) && !known.has(id),
    );
    if (suspects.length === 0) return 0;

    await new Promise((resolve) =>
      setTimeout(resolve, this.deps.settleMs ?? 30_000),
    );
    const stillKnown = await store.knownProviderKeyIds();
    let deleted = 0;
    for (const id of suspects.filter((id) => !stillKnown.has(id))) {
      await virtualKeys.repin(await store.principalsPinnedTo(id));
      await bifrost.deleteProviderKey(id);
      log("provider_key_orphan_deleted", { providerKeyId: id });
      deleted++;
    }
    return deleted;
  }
}
