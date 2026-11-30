import { log } from "./logging.js";

const REFRESH_AFTER_MS = 24 * 3_600_000;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_NAME_LENGTH = 200;

/**
 * Cleans a display name before it is stored or shown: whitespace runs (including tabs and newlines) become one
 * space, Unicode control (Cc) and format (Cf) characters (bidi overrides, zero-width marks) are removed, and the
 * result is trimmed and capped. Returns null when nothing is left.
 */
export function cleanDisplayName(raw: string): string | null {
  const cleaned = raw
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const capped = Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join("").trim();
  return capped === "" ? null : capped;
}

/** The principal fields the refresh decision needs. */
export interface ProfileSubject {
  id: string;
  profileCheckedAt: Date | null;
}

/** Where fetched names go. A null `name` leaves the stored display name alone (a CLI-set name survives). */
export interface ProfileStore {
  recordProfileCheck(
    principalId: string,
    name: string | null,
    checkedAt: Date,
  ): Promise<void>;
}

export interface ProfileFetcherOptions {
  issuerUrl: string;
  store: ProfileStore;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

/**
 * Keeps principals' display names fresh from the identity provider's userinfo endpoint (docs/phase4-api.md §3).
 * Refreshing is fire-and-forget: it never delays or fails the request that triggered it, and it keeps only `name`.
 */
export class ProfileFetcher {
  private endpoint: Promise<string> | undefined;
  private readonly inFlight = new Set<string>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: ProfileFetcherOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  /** Starts a refresh when the last check is missing or older than 24 h. `authorization` is the user's own header. */
  refreshIfStale(principal: ProfileSubject, authorization: string): void {
    const checked = principal.profileCheckedAt;
    if (checked && this.now().getTime() - checked.getTime() < REFRESH_AFTER_MS)
      return;
    if (this.inFlight.has(principal.id)) return;
    this.inFlight.add(principal.id);
    void this.refresh(principal.id, authorization).finally(() =>
      this.inFlight.delete(principal.id),
    );
  }

  /** Resolves when the attempt is over, whether it succeeded or not. Never rejects. */
  async refresh(principalId: string, authorization: string): Promise<void> {
    let name: string | null = null;
    try {
      name = await this.fetchName(authorization);
    } catch (e) {
      // The message is ours (status or error name), never the token or the response body.
      log("userinfo_failed", {
        principalId,
        error: e instanceof Error ? e.message : "unknown error",
      });
    }
    try {
      await this.options.store.recordProfileCheck(
        principalId,
        name,
        this.now(),
      );
    } catch (e) {
      log("userinfo_store_failed", {
        principalId,
        error: e instanceof Error ? e.message : "unknown error",
      });
    }
  }

  private async fetchName(authorization: string): Promise<string | null> {
    const response = await this.fetchFn(await this.userinfoEndpoint(), {
      headers: { authorization, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch((e: unknown) => {
      throw new Error(
        `request failed: ${e instanceof Error ? e.name : "error"}`,
      );
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`userinfo returned ${response.status}`);
    }
    const claims = (await response.json().catch(() => undefined)) as
      { name?: unknown } | undefined;
    return typeof claims?.name === "string"
      ? cleanDisplayName(claims.name)
      : null;
  }

  /** Discovered once and cached; a failed discovery is retried on the next refresh. */
  private userinfoEndpoint(): Promise<string> {
    this.endpoint ??= this.discover().catch((e: unknown) => {
      this.endpoint = undefined;
      throw e;
    });
    return this.endpoint;
  }

  private async discover(): Promise<string> {
    const issuer = this.options.issuerUrl;
    const response = await this.fetchFn(
      `${issuer.endsWith("/") ? issuer : `${issuer}/`}.well-known/openid-configuration`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    ).catch((e: unknown) => {
      throw new Error(
        `discovery failed: ${e instanceof Error ? e.name : "error"}`,
      );
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`discovery returned ${response.status}`);
    }
    const document = (await response.json().catch(() => undefined)) as
      { issuer?: unknown; userinfo_endpoint?: unknown } | undefined;
    if (document?.issuer !== issuer)
      throw new Error("discovery issuer does not match ISSUER_URL");
    const endpoint = document.userinfo_endpoint;
    // The user's bearer token goes to this URL, so it must be https.
    if (
      typeof endpoint !== "string" ||
      !URL.canParse(endpoint) ||
      new URL(endpoint).protocol !== "https:"
    )
      throw new Error("discovery has no https userinfo_endpoint");
    return endpoint;
  }
}
