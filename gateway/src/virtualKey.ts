import { HttpError } from "./errors.js";
import { log } from "./logging.js";

const LOOKUP_TIMEOUT_MS = 5_000;

interface Entry {
  key: string;
  expiresAt: number;
}

export interface VirtualKeyOptions {
  accountsUrl: string;
  serviceToken: string;
  ttlMs?: number;
  fetchFn?: typeof fetch;
  now?: () => number;
}

/**
 * Looks up each person's Bifrost virtual key from the accounts service and caches it per subject.
 * The cache is in memory only and may reset on restart. Entries expire after `ttlMs` and are dropped when
 * Bifrost rejects the key, so a revoked or re-pinned key is picked up on the next request.
 */
export class VirtualKeyResolver {
  private readonly cache = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: VirtualKeyOptions) {
    this.ttlMs = options.ttlMs ?? 60_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /**
   * Returns the virtual key for `subject`. `authorization` is the phone's own header, which accounts verifies again.
   * @throws HttpError 403 `no_model_access` when accounts says the person has no model access, 503
   *   `accounts_unavailable` for anything else that goes wrong.
   */
  async get(subject: string, authorization: string): Promise<string> {
    const cached = this.cache.get(subject);
    if (cached && cached.expiresAt > this.now()) return cached.key;

    let response: Response;
    try {
      response = await this.fetchFn(
        `${this.options.accountsUrl}/internal/virtual-key`,
        {
          headers: {
            authorization,
            "x-samu-service-token": this.options.serviceToken,
          },
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        },
      );
    } catch (e) {
      log("accounts_unreachable", { error: String(e) });
      throw unavailable();
    }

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
      // A 401 or 404 here, with a token the gateway just accepted, means the two services are misconfigured.
      await response.body?.cancel();
      log("accounts_rejected_lookup", { status: response.status });
      throw unavailable();
    }

    const body = (await response.json().catch(() => undefined)) as
      { virtualKey?: unknown } | undefined;
    if (typeof body?.virtualKey !== "string" || body.virtualKey === "") {
      log("accounts_bad_lookup_response");
      throw unavailable();
    }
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
}

function unavailable(): HttpError {
  return new HttpError(
    503,
    "Accounts service unavailable",
    {},
    "accounts_unavailable",
  );
}
