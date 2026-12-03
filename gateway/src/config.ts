import {
  duration,
  httpsUrl,
  integer,
  required,
  trimTrailingSlash,
  url,
} from "@samu/server-kit";

export interface Config {
  /** Release version baked into the image; "dev" outside a CI build. */
  version: string;
  port: number;
  /** Issuer exactly as it appears in the token's `iss` claim. */
  issuerUrl: string;
  /** If unset, discovered from the issuer's OpenID configuration. */
  jwksUrl: string | undefined;
  audience: string;
  /** Base URL of the LLM gateway; the allowlisted inference path (e.g. `/v1/responses`) is appended. */
  upstreamUrl: string;
  /** Base URL of the accounts service, which hands out each person's virtual key. */
  accountsUrl: string;
  /** Sent as `x-samu-service-token` to accounts; must equal accounts' ACCOUNTS_GATEWAY_TOKEN. */
  accountsGatewayToken: string;
  /** Base URL of the MCP server (remote tools); `/mcp` is appended. If unset, the route is 404. */
  mcpUrl: string | undefined;
  /** The gateway's public base URL (https): the OAuth client metadata URL is built from it. */
  publicBaseUrl: string;
  rateLimit: {
    perMinute: number;
    burst: number;
    /** The second, stricter limiter for credential and grant writes (docs/phase4-api.md §2). */
    writePerMinute: number;
    writeBurst: number;
  };
  /** How long request/response bodies are kept on disk. 0 disables body logging (except in debug mode). */
  logBodyRetentionMs: number;
  /** Subjects whose request/response bodies may be logged, debug mode included. Empty logs no bodies. */
  logBodySubjects: string[];
  logDir: string;
  debugDurationMs: number;
  maxBodyBytes: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    version: env.SAMU_VERSION || "dev",
    port: integer(env, "PORT", 8080),
    issuerUrl: httpsUrl(env, "ISSUER_URL"),
    jwksUrl: env.JWKS_URL ? httpsUrl(env, "JWKS_URL") : undefined,
    audience: required(env, "AUDIENCE"),
    upstreamUrl: trimTrailingSlash(url(env, "UPSTREAM_URL")),
    accountsUrl: trimTrailingSlash(url(env, "ACCOUNTS_URL")),
    accountsGatewayToken: required(env, "ACCOUNTS_GATEWAY_TOKEN"),
    mcpUrl: env.MCP_URL ? trimTrailingSlash(url(env, "MCP_URL")) : undefined,
    publicBaseUrl: trimTrailingSlash(httpsUrl(env, "PUBLIC_BASE_URL")),
    rateLimit: {
      perMinute: integer(env, "RATE_LIMIT_PER_MINUTE", 20),
      burst: integer(env, "RATE_LIMIT_BURST", 5),
      writePerMinute: integer(env, "RATE_LIMIT_WRITE_PER_MINUTE", 5),
      writeBurst: integer(env, "RATE_LIMIT_WRITE_BURST", 3),
    },
    logBodyRetentionMs: duration(env, "LOG_BODY_RETENTION", "24h"),
    logBodySubjects: (env.LOG_BODY_SUBJECTS ?? "")
      .split(",")
      .map((subject) => subject.trim())
      .filter((subject) => subject !== ""),
    logDir: env.LOG_DIR ?? "logs",
    debugDurationMs: duration(env, "DEBUG_DURATION", "30m"),
    maxBodyBytes: integer(env, "MAX_BODY_BYTES", 256 * 1024),
  };
}
