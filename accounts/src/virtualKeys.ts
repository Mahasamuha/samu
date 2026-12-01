import { HttpError, log } from "@samu/server-kit";
import type { BifrostAdmin } from "./bifrost.js";
import type { Config } from "./config.js";
import type { Resolution } from "./resolution.js";

export const ANTHROPIC = "anthropic";

/** The error for a Bifrost failure; the cause is logged where it happened and never reaches the client. */
export function bifrostUnavailable(): HttpError {
  return new HttpError(
    502,
    "Model gateway unavailable",
    {},
    "bifrost_unavailable",
  );
}

/**
 * Re-pins virtual keys after a credential or grant change has committed (each principal's lock is taken
 * separately).
 * @throws HttpError 502 `bifrost_unavailable` when Bifrost didn't take the change.
 */
export async function repinOrThrow(
  virtualKeys: { repin(principalIds: readonly string[]): Promise<void> },
  principalIds: readonly string[],
): Promise<void> {
  try {
    await virtualKeys.repin(principalIds);
  } catch {
    // repin logs each failing principal; the caller learns only that Bifrost didn't take the change.
    log("repin_incomplete", { count: principalIds.length });
    throw bifrostUnavailable();
  }
}

/** A principal's stored virtual key. `value` is decrypted. */
export interface StoredVirtualKey {
  bifrostVirtualKeyId: string;
  value: string;
  /** Provider key the Bifrost key is pinned to; null while deactivated. */
  pinnedProviderKeyId: string | null;
}

/** Everything the virtual-key logic reads and writes for one principal, inside one locked transaction. */
export interface ProvisioningTx {
  resolveCredential(
    principalId: string,
    connectorId: string,
  ): Promise<Resolution | undefined>;
  getVirtualKey(principalId: string): Promise<StoredVirtualKey | undefined>;
  /** Inserts or replaces the principal's virtual key row; the value is encrypted by the store. */
  saveVirtualKey(principalId: string, key: StoredVirtualKey): Promise<void>;
  setPinned(
    principalId: string,
    pinnedProviderKeyId: string | null,
  ): Promise<void>;
}

export interface ProvisioningStore {
  /**
   * Runs `fn` in a transaction holding `pg_advisory_xact_lock` on the principal, so concurrent provisioning for
   * one person is serialized (docs/phase4-api.md §4).
   */
  withPrincipalLock<T>(
    principalId: string,
    fn: (tx: ProvisioningTx) => Promise<T>,
  ): Promise<T>;
}

export type VirtualKeyDefaults = Pick<
  Config,
  "defaultBudgetUsd" | "defaultBudgetReset" | "allowedModels"
>;

/**
 * Keeps each principal's Bifrost virtual key pointed at the provider key their `anthropic` credential resolves to.
 * Resolution happens here, when keys and grants change and on lookup, not per LLM request: Bifrost enforces the
 * pin (docs/phase4-plan.md §2).
 */
export class VirtualKeyService {
  constructor(
    private readonly store: ProvisioningStore,
    private readonly bifrost: BifrostAdmin,
    private readonly defaults: VirtualKeyDefaults,
  ) {}

  /**
   * Returns the principal's virtual key value, creating the key or re-pinning it first if needed.
   * @throws HttpError 403 `no_model_access` when no `anthropic` credential resolves for the principal.
   */
  async lookup(principalId: string): Promise<string> {
    const synced = await this.store.withPrincipalLock(principalId, (tx) =>
      this.sync(tx, principalId, true),
    );
    if (!synced)
      throw new HttpError(
        403,
        "No language model access",
        {},
        "no_model_access",
      );
    // The audit trail for the LLM (docs/phase4-plan.md §3); the gateway caches the answer for a minute.
    log("resolve", {
      principalId,
      connector: ANTHROPIC,
      credentialId: synced.resolution.credentialId,
      source: synced.resolution.source,
    });
    return synced.value;
  }

  /**
   * Recomputes resolution for each principal and updates their existing virtual key: re-pinned, reactivated, or
   * deactivated when nothing resolves any more. Principals without a key are skipped (theirs is created on first
   * lookup). Runs every principal even if one fails, then reports the failures together.
   */
  async repin(principalIds: readonly string[]): Promise<void> {
    const failures: unknown[] = [];
    for (const principalId of principalIds) {
      try {
        await this.store.withPrincipalLock(principalId, (tx) =>
          this.sync(tx, principalId, false),
        );
      } catch (e) {
        log("repin_failed", {
          principalId,
          error: e instanceof Error ? e.message : "unknown error",
        });
        failures.push(e);
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, "re-pinning virtual keys failed");
  }

  /** Brings Bifrost and the stored row in line with resolution. Returns the key, or undefined if none applies. */
  private async sync(
    tx: ProvisioningTx,
    principalId: string,
    create: boolean,
  ): Promise<{ value: string; resolution: Resolution } | undefined> {
    const resolution = await tx.resolveCredential(principalId, ANTHROPIC);
    const existing = await tx.getVirtualKey(principalId);

    if (!resolution) {
      // Deactivated rather than emptied or deleted: Bifrost answers an empty key list with 400, and spend history stays.
      if (existing && existing.pinnedProviderKeyId !== null) {
        await this.bifrost.updateVirtualKey(existing.bifrostVirtualKeyId, {
          isActive: false,
        });
        await tx.setPinned(principalId, null);
        log("virtual_key_deactivated", { principalId });
      }
      return undefined;
    }

    const providerKeyId = resolution.bifrostProviderKeyId;
    if (!providerKeyId)
      throw new Error(
        `anthropic credential ${resolution.credentialId} has no Bifrost provider key`,
      );

    if (!existing) {
      if (!create) return undefined;
      const name = `samu-${principalId}`;
      // Bifrost refuses a second key with the same name. A previous attempt that created the key in Bifrost but
      // failed before the row was saved leaves one behind, which would block this principal for good.
      for (const orphan of await this.bifrost.findVirtualKeysByName(name)) {
        await this.bifrost.deleteVirtualKey(orphan.id);
        log("virtual_key_orphan_deleted", {
          principalId,
          virtualKeyId: orphan.id,
        });
      }
      const created = await this.bifrost.createVirtualKey({
        name,
        providerKeyIds: [providerKeyId],
        allowedModels: this.defaults.allowedModels,
        budget: {
          maxLimit: this.defaults.defaultBudgetUsd,
          resetDuration: this.defaults.defaultBudgetReset,
        },
      });
      await tx.saveVirtualKey(principalId, {
        bifrostVirtualKeyId: created.id,
        value: created.value,
        pinnedProviderKeyId: providerKeyId,
      });
      log("virtual_key_created", {
        principalId,
        credentialId: resolution.credentialId,
      });
      return { value: created.value, resolution };
    }

    if (existing.pinnedProviderKeyId !== providerKeyId) {
      await this.bifrost.updateVirtualKey(existing.bifrostVirtualKeyId, {
        providerKeyIds: [providerKeyId],
        allowedModels: this.defaults.allowedModels,
        isActive: true,
      });
      await tx.setPinned(principalId, providerKeyId);
      log("virtual_key_repinned", {
        principalId,
        credentialId: resolution.credentialId,
      });
    }
    return { value: existing.value, resolution };
  }
}
