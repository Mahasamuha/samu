import {
  ConfigError,
  httpsUrl,
  integer,
  list,
  positiveNumber,
  required,
  trimTrailingSlash,
  url,
} from "@samu/server-kit";

import { CALLERS, type Caller } from "./auth.js";
export interface MasterKey {
  version: number;
  /** Raw 32-byte AES-256 key. */
  key: Buffer;
}

/** Where Postgres is. The password is read from a file (a compose secret) whenever a connection opens. */
export interface DatabaseConfig {
  host: string;
  port: number;
  user: string;
  name: string;
  passwordFile: string;
  /** Maximum pool size. Lookups hold a connection while they call Bifrost, so this bounds concurrent lookups. */
  poolMax: number;
}

export interface Config {
  /** Release version baked into the image; "dev" outside a CI build. */
  version: string;
  port: number;
  database: DatabaseConfig;
  /** Current key, used for every new encryption. */
  masterKey: MasterKey;
  /** Old key kept during rotation so rows not yet re-encrypted still decrypt. Its version is the current one minus 1. */
  previousMasterKey: MasterKey | undefined;
  /** Per-caller secrets for `x-samu-service-token`; each caller may only use its own routes. */
  serviceTokens: Record<Exclude<Caller, "summarizer">, string> & {
    /** Unset when summarization isn't deployed: the summarizer caller then doesn't exist. */
    summarizer: string | undefined;
  };
  /** Issuer exactly as it appears in the token's `iss` claim. */
  issuerUrl: string;
  /** If unset, discovered from the issuer's OpenID configuration. */
  jwksUrl: string | undefined;
  audience: string;
  /** The gateway's public base URL; used to build the OAuth client metadata URL. */
  publicBaseUrl: string;
  bifrostAdminUrl: string;
  /** Bifrost's admin account; its Basic credentials are the only way to the management API (docs/phase4-notes.md V1). */
  bifrostAdminUser: string;
  bifrostAdminPassword: string;
  defaultBudgetUsd: number;
  /** Bifrost budget reset period (e.g. "1M"); passed through to Bifrost. */
  defaultBudgetReset: string;
  allowedModels: string[];
  /** Upstream MCP URL of the Constellation connector; the connector is unavailable when unset. */
  constellationMcpUrl: string | undefined;
}

const MIN_SERVICE_TOKEN_LENGTH = 32;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const serviceTokens: Config["serviceTokens"] = {
    gateway: serviceToken(env, "ACCOUNTS_GATEWAY_TOKEN"),
    mcp: serviceToken(env, "ACCOUNTS_MCP_TOKEN"),
    summarizer: env.ACCOUNTS_SUMMARIZER_TOKEN
      ? serviceToken(env, "ACCOUNTS_SUMMARIZER_TOKEN")
      : undefined,
  };
  checkDistinct(serviceTokens);
  return {
    version: env.SAMU_VERSION || "dev",
    port: integer(env, "PORT", 8080),
    database: {
      host: required(env, "DATABASE_HOST"),
      port: integer(env, "DATABASE_PORT", 5432),
      user: required(env, "DATABASE_USER"),
      name: required(env, "DATABASE_NAME"),
      passwordFile: required(env, "DATABASE_PASSWORD_FILE"),
      poolMax: positiveInteger(env, "DATABASE_POOL_MAX", 10),
    },
    ...masterKeys(env),
    serviceTokens,
    issuerUrl: httpsUrl(env, "ISSUER_URL"),
    jwksUrl: env.JWKS_URL ? httpsUrl(env, "JWKS_URL") : undefined,
    audience: required(env, "AUDIENCE"),
    publicBaseUrl: trimTrailingSlash(httpsUrl(env, "PUBLIC_BASE_URL")),
    bifrostAdminUrl: trimTrailingSlash(url(env, "BIFROST_ADMIN_URL")),
    bifrostAdminUser: required(env, "BIFROST_ADMIN_USER"),
    bifrostAdminPassword: required(env, "BIFROST_ADMIN_PASSWORD"),
    defaultBudgetUsd: positiveNumber(env, "DEFAULT_BUDGET_USD"),
    defaultBudgetReset: required(env, "DEFAULT_BUDGET_RESET"),
    allowedModels: list(env, "ALLOWED_MODELS"),
    constellationMcpUrl: env.CONSTELLATION_MCP_URL
      ? trimTrailingSlash(httpsUrl(env, "CONSTELLATION_MCP_URL"))
      : undefined,
  };
}

function positiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const value = integer(env, name, fallback);
  if (value < 1) throw new ConfigError(`${name} must be a positive integer`);
  return value;
}

/**
 * identifyCaller returns the first caller whose token matches, so a shared value would give a later caller an
 * earlier one's routes. The error names only the tokens that are set, never their values.
 */
function checkDistinct(tokens: Config["serviceTokens"]): void {
  const set = CALLERS.flatMap((caller) => {
    const token = tokens[caller];
    return token === undefined
      ? []
      : [{ name: `ACCOUNTS_${caller.toUpperCase()}_TOKEN`, token }];
  });
  if (new Set(set.map((entry) => entry.token)).size !== set.length) {
    const names = set.map((entry) => entry.name);
    throw new ConfigError(
      `${names.slice(0, -1).join(", ")} and ${names.at(-1)} must differ`,
    );
  }
}

function serviceToken(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  if (value.length < MIN_SERVICE_TOKEN_LENGTH)
    throw new ConfigError(
      `${name} must be at least ${MIN_SERVICE_TOKEN_LENGTH} characters`,
    );
  return value;
}

/** 32 bytes in padded base64 is always 43 characters plus one "=". */
const BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/;

/** Reads a base64 AES-256 key; `version` is validated by the caller's choice of name. */
function decodeKey(env: NodeJS.ProcessEnv, name: string): Buffer {
  const encoded = required(env, name);
  if (!BASE64_KEY.test(encoded))
    throw new ConfigError(`${name} must be base64 of exactly 32 bytes`);
  return Buffer.from(encoded, "base64");
}

function masterKeys(
  env: NodeJS.ProcessEnv,
): Pick<Config, "masterKey" | "previousMasterKey"> {
  const version = Number(required(env, "ACCOUNTS_MASTER_KEY_VERSION"));
  if (!Number.isInteger(version) || version < 1)
    throw new ConfigError(
      "ACCOUNTS_MASTER_KEY_VERSION must be a positive integer",
    );
  const masterKey = { version, key: decodeKey(env, "ACCOUNTS_MASTER_KEY") };
  if (!env.ACCOUNTS_MASTER_KEY_PREVIOUS)
    return { masterKey, previousMasterKey: undefined };
  // The contract names no version for the old key; rotation moves up by one, so it is the previous number.
  if (version < 2)
    throw new ConfigError(
      "ACCOUNTS_MASTER_KEY_PREVIOUS needs ACCOUNTS_MASTER_KEY_VERSION of at least 2",
    );
  return {
    masterKey,
    previousMasterKey: {
      version: version - 1,
      key: decodeKey(env, "ACCOUNTS_MASTER_KEY_PREVIOUS"),
    },
  };
}
