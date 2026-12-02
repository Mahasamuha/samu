import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "@samu/server-kit";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import type { DatabaseConfig } from "../config.js";
import { readSecretFile } from "../secrets.js";
import * as schema from "./schema.js";

export type Database = NodePgDatabase<typeof schema>;

/** Migrations ship next to `dist/` in the image (`/app/drizzle`) and next to `src/` in a checkout. */
const MIGRATIONS_FOLDER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../drizzle",
);

const PING_TIMEOUT_MS = 2_000;
const MIGRATE_RETRY_MS = 5_000;

/**
 * The Postgres pool, the Drizzle instance and the migration state.
 * Nothing connects at construction: pg opens connections on first use, so the process can start (and answer
 * /healthz) while the database is still coming up.
 */
export class Accounts {
  readonly pool: pg.Pool;
  readonly db: Database;
  private migrated = false;
  private retry: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(database: DatabaseConfig) {
    this.pool = new pg.Pool({
      host: database.host,
      port: database.port,
      user: database.user,
      database: database.name,
      // Read per connection, not at startup: a missing file then only makes the database unavailable,
      // and /healthz still answers.
      password: () => readSecretFile(database.passwordFile),
      max: database.poolMax,
      connectionTimeoutMillis: PING_TIMEOUT_MS,
    });
    // An idle client dropped by the server emits here; without a listener Node would crash the process.
    this.pool.on("error", (e) => log("db_pool_error", { error: e.message }));
    this.db = drizzle(this.pool, { schema });
  }

  /**
   * Applies pending migrations, retrying until they succeed. Returns immediately; progress is logged.
   * A database that is down at startup therefore delays the schema, not the process. `onMigrated` runs once they are applied.
   */
  startMigrating(onMigrated?: () => void): void {
    const attempt = (): void => {
      migrate(this.db, { migrationsFolder: MIGRATIONS_FOLDER }).then(
        () => {
          this.migrated = true;
          log("migrated");
          onMigrated?.();
        },
        (e: unknown) => {
          log("migrate_failed", {
            error: e instanceof Error ? e.message : String(e),
            retryInMs: MIGRATE_RETRY_MS,
          });
          if (this.stopped) return;
          this.retry = setTimeout(attempt, MIGRATE_RETRY_MS);
          this.retry.unref();
        },
      );
    };
    attempt();
  }

  /** True when migrations have been applied and the database answers a trivial query within the timeout. */
  async healthy(): Promise<boolean> {
    if (!this.migrated) return false;
    try {
      // A race rather than pool query_timeout, which would also cap migrations.
      await Promise.race([
        this.pool.query("SELECT 1"),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("ping timed out")),
            PING_TIMEOUT_MS,
          ).unref(),
        ),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retry);
    await this.pool.end();
  }
}
