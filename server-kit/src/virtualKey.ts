import {
  accountsUnavailable,
  requestAccounts,
  type AccountsRequestOptions,
} from "./accounts.js";
import { HttpError } from "./errors.js";
import { log } from "./log.js";

interface Entry {
  key: string;
  expiresAt: number;
}

export interface VirtualKeyCacheOptions {
  /** How to reach accounts, with the caller's own service token. */
  accounts: AccountsRequestOptions;
  /** The caller's virtual-key route at accounts, e.g. `/internal/virtual-key` (docs/phase4-api.md §3.1, §3.4). */
  path: string;
  /** Default 60 s. */
  ttlMs?: number;
  now?: () => number;
  /** Called with every status accounts answers, before it is interpreted. Must not throw. */
  onStatus?: (status: number) => void;
}

/**
 * Looks up each person's Bifrost virtual key from the accounts service and caches it per subject.
 * The cache is in memory only and may reset on restart. Entries expire after `ttlMs` and are dropped when
 * Bifrost rejects the key, so a revoked or re-pinned key is picked up on the next request.
 */
export class VirtualKeyCache {
  private readonly cache = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly options: VirtualKeyCacheOptions) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * Returns the virtual key for `subject`.
   * @param authorization The caller's token header (the phone's, or the internal token), which accounts verifies again.
   * @throws HttpError 403 `no_model_access` when accounts says the person has no model access, 503
   *   `accounts_unavailable` for anything else that goes wrong.
   */
  async get(subject: string, authorization: string): Promise<string> {
    const cached = this.cache.get(subject);
    if (cached && cached.expiresAt > this.now()) return cached.key;

    const response = await requestAccounts(
      this.options.accounts,
      "GET",
      this.options.path,
      { authorization },
    );
    this.options.onStatus?.(response.status);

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
    if (!response.ok) {
      // A 401 or 404 here, with a token the caller just verified, means the two services are misconfigured.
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

  /** Forgets the cached key, e.g. after Bifrost rejected it. */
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
