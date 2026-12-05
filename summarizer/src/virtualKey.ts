import {
  accountsUnavailable,
  HttpError,
  log,
  requestAccounts,
  type AccountsRequestOptions,
} from "@samu/server-kit";

interface Entry {
  key: string;
  expiresAt: number;
}

export interface VirtualKeyOptions extends AccountsRequestOptions {
  ttlMs?: number;
  now?: () => number;
}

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
 * `GET /internal/summarizer/virtual-key` at accounts (docs/phase4-api.md §3.4), cached per subject in memory for a
 * minute. The cache may reset on restart. Entries are dropped when Bifrost rejects the key, so a revoked or
 * re-pinned key is picked up on the next request.
 */
export class AccountsVirtualKeys implements VirtualKeySource {
  private readonly cache = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private notEnabledLogged = false;

  constructor(private readonly options: VirtualKeyOptions) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  async get(subject: string, authorization: string): Promise<string> {
    const cached = this.cache.get(subject);
    if (cached && cached.expiresAt > this.now()) return cached.key;

    const response = await requestAccounts(
      this.options,
      "GET",
      "/internal/summarizer/virtual-key",
      { authorization },
    );
    if (response.status === 403) {
      await response.body?.cancel();
      this.cache.delete(subject);
      throw new HttpError(
        403,
        "No language model access",
        {},
        "no_model_access",
      );
    }
    if (response.status === 404 && !this.notEnabledLogged) {
      // Accounts has no summarizer caller (ACCOUNTS_SUMMARIZER_TOKEN unset there, or a different value): a
      // configuration mismatch, logged once so it doesn't flood the log.
      this.notEnabledLogged = true;
      log("summarizer_not_enabled_at_accounts");
    }
    if (!response.ok) {
      // A 401 or 404 here, with a token this service just verified, means the services are misconfigured (a 404 is
      // logged above).
      await response.body?.cancel();
      log("accounts_rejected_lookup", { status: response.status });
      throw accountsUnavailable();
    }
    const body = (await response.json().catch(() => undefined)) as
      { virtualKey?: unknown } | undefined;
    if (typeof body?.virtualKey !== "string" || body.virtualKey === "") {
      log("accounts_bad_lookup_response");
      throw accountsUnavailable();
    }
    this.prune();
    this.cache.set(subject, {
      key: body.virtualKey,
      expiresAt: this.now() + this.ttlMs,
    });
    return body.virtualKey;
  }

  drop(subject: string): void {
    this.cache.delete(subject);
  }

  /** Drops expired entries, so subjects that stopped calling don't accumulate. Runs on every insert. */
  private prune(): void {
    const now = this.now();
    for (const [subject, entry] of this.cache)
      if (entry.expiresAt <= now) this.cache.delete(subject);
  }
}
