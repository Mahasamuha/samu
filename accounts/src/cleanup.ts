import { log } from "@samu/server-kit";

/** The rows the hourly job removes. */
export interface CleanupStore {
  /** Deletes signing keys whose validity has ended; returns how many. */
  deleteExpiredSigningKeys(now: Date): Promise<number>;
  /** Deletes pending OAuth flows that have expired or been used; returns how many. */
  deleteSpentOAuthPending(now: Date): Promise<number>;
}

export interface CleanupOptions {
  now?: () => number;
  intervalMs?: number;
  /** Also run after the database cleanup: deletes orphaned Bifrost provider keys, returning how many. */
  reconcileProviderKeys?: () => Promise<number>;
}

/**
 * Removes expired signing keys and expired or used pending OAuth flows (docs/phase4-api.md §8). `start` runs it
 * once at once and then hourly; a failure (say, the database is still coming up) is logged and the next run tries again.
 */
export class Cleanup {
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => number;

  constructor(
    private readonly store: CleanupStore,
    private readonly options: CleanupOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  /** One pass. Counts are logged, never row contents. */
  async run(): Promise<{
    signingKeys: number;
    oauthPending: number;
    providerKeys: number;
  }> {
    const now = new Date(this.now());
    const result = {
      signingKeys: await this.store.deleteExpiredSigningKeys(now),
      oauthPending: await this.store.deleteSpentOAuthPending(now),
      providerKeys: await (this.options.reconcileProviderKeys?.() ?? 0),
    };
    if (
      result.signingKeys > 0 ||
      result.oauthPending > 0 ||
      result.providerKeys > 0
    )
      log("cleanup", result);
    return result;
  }

  start(): void {
    const tick = () =>
      this.run().catch((e: unknown) =>
        log("cleanup_failed", {
          error: e instanceof Error ? e.message : "unknown error",
        }),
      );
    void tick();
    this.timer = setInterval(
      () => void tick(),
      this.options.intervalMs ?? 3_600_000,
    );
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
