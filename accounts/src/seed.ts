import type { BifrostAdmin } from "./bifrost.js";
import { getConnector, validateFields } from "./catalog.js";
import type { CredentialTx } from "./credentials.js";
import type { Principal, PrincipalStore } from "./principals.js";
import {
  ANTHROPIC,
  type ProvisioningTx,
  type VirtualKeyDefaults,
} from "./virtualKeys.js";

/** Writes only the seed needs, on top of what virtual-key provisioning and credential writes use. */
export interface SeedTx extends ProvisioningTx, CredentialTx {
  /** Inserts or replaces the principal's credential for the connector; returns its id. The fields are encrypted. */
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
  /** The three Anthropic values go together; leave all out to import only `connectors` (a later rerun). */
  anthropicApiKey?: string;
  virtualKeyId?: string;
  virtualKeyValue?: string;
  /** Fields for other API-key connectors to import as the owner's credentials, by connector id (catalog field names). */
  connectors?: Record<string, Record<string, string>>;
}

/**
 * Creates the owner principal and adopts what is already in Bifrost. The Anthropic key becomes their credential
 * with its own new Bifrost provider key (`anthropic-<credential id>`, holding the literal key), never the
 * config-defined one, which Bifrost keeps as an env reference. The existing virtual key (budget and spend
 * included) becomes their key row and is re-pinned to the new provider key. Rerunning reuses the provider key and
 * only re-pins: changing the key value is the credentials route's job (WP-3). Other connectors in `connectors`
 * (Brave, Pirate Weather, Plex) become the owner's credentials, validated like a credential write; rerunning
 * replaces their values.
 * @returns the owner's principal id, the `anthropic` credential id (undefined when only connectors were imported),
 *   whether an existing provider key was reused, and the ids of the other connectors imported.
 */
export async function seedOwner(
  deps: {
    principals: Pick<PrincipalStore, "upsertBySubject">;
    store: SeedStore;
    bifrost: BifrostAdmin;
    defaults: Pick<VirtualKeyDefaults, "allowedModels">;
  },
  input: SeedInput,
): Promise<{
  principal: Principal;
  credentialId: string | undefined;
  reused: boolean;
  imported: string[];
}> {
  const { anthropicApiKey, virtualKeyId, virtualKeyValue } = input;
  const anthropicGiven = [
    anthropicApiKey,
    virtualKeyId,
    virtualKeyValue,
  ].filter((value) => value !== undefined).length;
  if (anthropicGiven !== 0 && anthropicGiven !== 3)
    throw new Error(
      "the Anthropic key, virtual key id and virtual key value go together",
    );
  const principal = await deps.principals.upsertBySubject(input.subject);
  const result = await deps.store.withPrincipalLock(
    principal.id,
    async (tx) => {
      // Before anything is written to Bifrost: a failure here leaves nothing to undo there.
      const imported: string[] = [];
      for (const [connectorId, raw] of Object.entries(input.connectors ?? {})) {
        const connector = getConnector(connectorId);
        if (!connector || connector.auth.kind !== "api_key")
          throw new Error(`cannot import ${connectorId}`);
        await tx.upsertApiKeyCredential(
          principal.id,
          connectorId,
          validateFields(connector, raw),
          null,
        );
        imported.push(connectorId);
      }
      if (
        anthropicApiKey === undefined ||
        virtualKeyId === undefined ||
        virtualKeyValue === undefined
      )
        return { credentialId: undefined, reused: false, imported };
      const existing = await tx.getApiKeyCredential(principal.id, ANTHROPIC);
      let credentialId = existing?.id;
      let providerKeyId = existing?.bifrostProviderKeyId ?? null;
      let createdKeyId: string | undefined;
      const reused = providerKeyId !== null;
      if (!providerKeyId) {
        const fields = { apiKey: anthropicApiKey };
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
          value: anthropicApiKey,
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
        await deps.bifrost.updateVirtualKey(virtualKeyId, {
          providerKeyIds: [providerKeyId],
          allowedModels: deps.defaults.allowedModels,
          isActive: true,
        });
        await tx.saveVirtualKey(principal.id, {
          bifrostVirtualKeyId: virtualKeyId,
          value: virtualKeyValue,
          pinnedProviderKeyId: providerKeyId,
        });
      } catch (e) {
        // The transaction rolls back the rows; the provider key made for this run would be left in Bifrost.
        if (createdKeyId)
          await deps.bifrost.deleteProviderKey(createdKeyId).catch(() => {});
        throw e;
      }
      return { credentialId, reused, imported };
    },
  );
  return { principal, ...result };
}
