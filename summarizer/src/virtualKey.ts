import {
  log,
  VirtualKeyCache,
  type AccountsRequestOptions,
} from "@samu/server-kit";

/** Where the summarizer gets the asking person's virtual key. An interface so the server can be tested without accounts. */
export interface VirtualKeySource {
  /**
   * @param authorization The internal token as the caller presented it, which accounts verifies again.
   * @throws HttpError 403 `no_model_access`, or 503 `accounts_unavailable` for anything else that goes wrong.
   */
  get(subject: string, authorization: string): Promise<string>;
  /** Forgets the cached key, e.g. after Bifrost rejected it. */
  drop(subject: string): void;
}

/**
 * The summarizer's own route at accounts (docs/phase4-api.md §3.4), cached per subject. A 404 means accounts has
 * no summarizer caller (ACCOUNTS_SUMMARIZER_TOKEN unset there, or a different value): a configuration mismatch,
 * logged once per process so it doesn't flood the log. The caller sees 503 `accounts_unavailable` as for any
 * other unexpected status.
 */
export function summarizerVirtualKeys(
  accounts: AccountsRequestOptions,
  options: { ttlMs?: number; now?: () => number } = {},
): VirtualKeySource {
  let notEnabledLogged = false;
  return new VirtualKeyCache({
    accounts,
    path: "/internal/summarizer/virtual-key",
    ...options,
    onStatus: (status) => {
      if (status !== 404 || notEnabledLogged) return;
      notEnabledLogged = true;
      log("summarizer_not_enabled_at_accounts");
    },
  });
}
