import type { BifrostAdmin } from "./bifrost.js";
import type { Principal, PrincipalStore } from "./principals.js";
import {
  ANTHROPIC,
  type ProvisioningTx,
  type VirtualKeyDefaults,
} from "./virtualKeys.js";

/** Writes only the seed needs, on top of what virtual-key provisioning uses. */
export interface SeedTx extends ProvisioningTx {
  /** Inserts or replaces the principal's credential for the connector; returns its id. The fields are encrypted. */
  /** The principal's existing credential for the connector, if any. */
  getApiKeyCredential(
    principalId: string,
    connectorId: string,
  ): Promise<{ id: string; bifrostProviderKeyId: string | null } | undefined>;
  upsertApiKeyCredential(
    principalId: string,
    connectorId: string,
    fields: Record<string, string>,
    bifrostProviderKeyId: string | null,
  ): Promise<string>;
}

export interface SeedStore {
  withPrincipalLock<T>(
    principalId: string,
    fn: (tx: SeedTx) => Promise<T>,
  ): Promise<T>;
}

/** The existing Bifrost state to adopt. All values are secrets or deployment ids: never log them. */
export interface SeedInput {
  subject: string;
  anthropicApiKey: string;
  virtualKeyId: string;
  virtualKeyValue: string;
}

/**
 * Creates the owner principal and adopts what is already in Bifrost. The Anthropic key becomes their credential
 * with its own new Bifrost provider key (`anthropic-<credential id>`, holding the literal key), never the
 * config-defined one, which Bifrost keeps as an env reference. The existing virtual key (budget and spend
 * included) becomes their key row and is re-pinned to the new provider key. Rerunning reuses the provider key and
 * only re-pins: changing the key value is the credentials route's job (WP-3).
 * @returns the owner's principal id and credential id, and whether an existing provider key was reused.
 */
export async function seedOwner(
  deps: {
    principals: PrincipalStore;
    store: SeedStore;
    bifrost: BifrostAdmin;
    defaults: Pick<VirtualKeyDefaults, "allowedModels">;
  },
  input: SeedInput,
): Promise<{ principal: Principal; credentialId: string; reused: boolean }> {
  const principal = await deps.principals.upsertBySubject(input.subject);
  const result = await deps.store.withPrincipalLock(
    principal.id,
    async (tx) => {
      const existing = await tx.getApiKeyCredential(principal.id, ANTHROPIC);
      let credentialId = existing?.id;
      let providerKeyId = existing?.bifrostProviderKeyId ?? null;
      let createdKeyId: string | undefined;
      const reused = providerKeyId !== null;
      if (!providerKeyId) {
        const fields = { apiKey: input.anthropicApiKey };
        credentialId = await tx.upsertApiKeyCredential(
          principal.id,
          ANTHROPIC,
          fields,
          null,
        );
        providerKeyId = `anthropic-${credentialId}`;
        // Before any other Bifrost write: a failure here rolls the credential row back too.
        await deps.bifrost.createProviderKey({
          id: providerKeyId,
          name: providerKeyId,
          value: input.anthropicApiKey,
          models: deps.defaults.allowedModels,
        });
        createdKeyId = providerKeyId;
        await tx.upsertApiKeyCredential(
          principal.id,
          ANTHROPIC,
          fields,
          providerKeyId,
        );
      }
      try {
        await deps.bifrost.updateVirtualKey(input.virtualKeyId, {
          providerKeyIds: [providerKeyId],
          allowedModels: deps.defaults.allowedModels,
          isActive: true,
        });
        await tx.saveVirtualKey(principal.id, {
          bifrostVirtualKeyId: input.virtualKeyId,
          value: input.virtualKeyValue,
          pinnedProviderKeyId: providerKeyId,
        });
      } catch (e) {
        // The transaction rolls back the rows; the provider key made for this run would be left in Bifrost.
        if (createdKeyId)
          await deps.bifrost.deleteProviderKey(createdKeyId).catch(() => {});
        throw e;
      }
      return { credentialId: credentialId as string, reused };
    },
  );
  return { principal, ...result };
}
