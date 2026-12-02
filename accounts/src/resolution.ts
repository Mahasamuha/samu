/** A credential that could serve a principal, with enough to decide which one wins. */
export interface Candidate {
  credentialId: string;
  ownerId: string;
  /** Bifrost provider key of an `anthropic` credential; null for other connectors. */
  bifrostProviderKeyId: string | null;
}

/** A grant that may apply to the principal: addressed to them, or to everyone (`granteeId` null). */
export interface GrantCandidate extends Candidate {
  grantId: string;
  granteeId: string | null;
  createdAt: Date;
}

export type ResolutionSource = "own" | "grant" | "wildcard";

export interface Resolution extends Candidate {
  source: ResolutionSource;
}

/**
 * Decides which credential a principal uses for a connector (docs/phase4-plan.md §3): their own, else an
 * explicit grant, else a wildcard grant, else none. Several grants of one kind: the oldest wins, then the lowest
 * grant id, so the outcome never depends on row order. Used for every connector, including the Anthropic key.
 */
export function resolveCredential(
  own: Candidate | undefined,
  grants: readonly GrantCandidate[],
): Resolution | undefined {
  if (own) return { ...own, source: "own" };
  const explicit = oldest(grants.filter((grant) => grant.granteeId !== null));
  if (explicit) return { ...strip(explicit), source: "grant" };
  const wildcard = oldest(grants.filter((grant) => grant.granteeId === null));
  if (wildcard) return { ...strip(wildcard), source: "wildcard" };
  return undefined;
}

function oldest(grants: GrantCandidate[]): GrantCandidate | undefined {
  return [...grants].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.grantId.localeCompare(b.grantId),
  )[0];
}

function strip(grant: GrantCandidate): Candidate {
  return {
    credentialId: grant.credentialId,
    ownerId: grant.ownerId,
    bifrostProviderKeyId: grant.bifrostProviderKeyId,
  };
}
