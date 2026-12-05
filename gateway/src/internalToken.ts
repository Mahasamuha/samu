import { accountsUnavailable, log } from "@samu/server-kit";
import type { AccountsClient } from "./accountsClient.js";

interface Entry {
  token: string;
  /** Epoch ms after which the entry is not used. */
  usableUntil: number;
}

export interface InternalTokenOptions {
  accounts: AccountsClient;
  /** How long before the token's own expiry it stops being used. Default 45 s, so MCP always gets a token with time for an upstream fetch and a summarizer call (docs/phase4-api.md §3.3). */
  marginMs?: number;
  now?: () => number;
}

/**
 * Gets the internal token the MCP server accepts (docs/phase4-api.md §3.3) by exchanging the phone's token at
 * accounts, and caches it per subject until shortly before it expires, so most requests need no call. The gateway
 * never mints or inspects these tokens; the phone's own token goes to accounts only, never on to MCP.
 */
export class InternalTokens {
  private readonly cache = new Map<string, Entry>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly marginMs: number;
  private readonly now: () => number;

  constructor(private readonly options: InternalTokenOptions) {
    this.marginMs = options.marginMs ?? 45_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * @param authorization The phone's own Authorization header, which accounts verifies.
   * @throws HttpError 503 `accounts_unavailable` for any failure, including a 403 (a misconfigured service token).
   */
  async get(subject: string, authorization: string): Promise<string> {
    const cached = this.cache.get(subject);
    if (cached && cached.usableUntil > this.now()) return cached.token;
    const pending =
      this.inFlight.get(subject) ??
      this.exchange(subject, authorization).finally(() =>
        this.inFlight.delete(subject),
      );
    this.inFlight.set(subject, pending);
    return pending;
  }

  /** Forgets the subject's token, e.g. after MCP rejected it. */
  drop(subject: string): void {
    this.cache.delete(subject);
  }

  private async exchange(
    subject: string,
    authorization: string,
  ): Promise<string> {
    const response = await this.options.accounts.request(
      "POST",
      "/internal/token-exchange",
      { authorization },
    );
    if (!response.ok) {
      await response.body?.cancel();
      log("token_exchange_failed", { status: response.status });
      throw accountsUnavailable();
    }
    const body = (await response.json().catch(() => undefined)) as
      { token?: unknown; expiresAt?: unknown } | undefined;
    const expiresAt = Date.parse(String(body?.expiresAt));
    if (
      typeof body?.token !== "string" ||
      body.token === "" ||
      Number.isNaN(expiresAt)
    ) {
      log("token_exchange_bad_response");
      throw accountsUnavailable();
    }
    this.prune();
    this.cache.set(subject, {
      token: body.token,
      usableUntil: expiresAt - this.marginMs,
    });
    return body.token;
  }

  private prune(): void {
    const now = this.now();
    for (const [subject, entry] of this.cache)
      if (entry.usableUntil <= now) this.cache.delete(subject);
  }
}
