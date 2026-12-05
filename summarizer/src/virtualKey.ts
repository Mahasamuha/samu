import {
  InternalTokenVerifier,
  log,
  RemoteKeySource,
  VirtualKeyCache,
  type AccountsRequestOptions,
  type Identity,
} from "@samu/server-kit";

/**
 * Logs `summarizer_not_enabled_at_accounts` the first time accounts answers 404 to either of the summarizer's
 * routes, and never again in this process. A 404 means accounts has no summarizer caller (ACCOUNTS_SUMMARIZER_TOKEN
 * unset there, or a different value): a configuration mismatch, logged once so it doesn't flood the log.
 */
export function notEnabledReporter(): (status: number) => void {
  let logged = false;
  return (status) => {
    if (status !== 404 || logged) return;
    logged = true;
    log("summarizer_not_enabled_at_accounts");
  };
}

/**
 * The summarizer's own virtual-key route at accounts (docs/phase4-api.md §3.4), cached per subject. A 404 reaches
 * `onStatus`; the caller sees 503 `accounts_unavailable` as for any other unexpected status.
 */
export function summarizerVirtualKeys(
  accounts: AccountsRequestOptions,
  onStatus?: (status: number) => void,
  options: { ttlMs?: number; now?: () => number } = {},
): VirtualKeyCache {
  return new VirtualKeyCache({
    accounts,
    path: "/internal/summarizer/virtual-key",
    ...options,
    onStatus,
  });
}

/**
 * What the handler needs from accounts: the internal-token verifier (keys fetched from accounts, cached and
 * refetched on an unknown kid; the user's token never reaches this service) and the virtual-key cache. Both report
 * a 404 from accounts through one `notEnabledReporter`.
 */
export function accountsDeps(accounts: AccountsRequestOptions): {
  verifier: { verify(authorization: string | undefined): Promise<Identity> };
  virtualKeys: VirtualKeyCache;
} {
  const onStatus = notEnabledReporter();
  return {
    verifier: new InternalTokenVerifier(
      new RemoteKeySource({ ...accounts, onStatus }),
    ),
    virtualKeys: summarizerVirtualKeys(accounts, onStatus),
  };
}
