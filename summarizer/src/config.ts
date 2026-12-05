import {
  ConfigError,
  integer,
  required,
  trimTrailingSlash,
  url,
} from "@samu/server-kit";

export interface Config {
  /** Release version baked into the image; "dev" outside a CI build. */
  version: string;
  port: number;
  /** Base URL of the accounts service, which hands out each person's virtual key. */
  accountsUrl: string;
  /** Sent as `x-samu-service-token` to accounts; must equal accounts' ACCOUNTS_SUMMARIZER_TOKEN. */
  accountsSummarizerToken: string;
  /** What the MCP service must present as `x-samu-service-token`. */
  mcpToken: string;
  /** Base URL of the Bifrost filter proxy: the only way to the model. */
  upstreamUrl: string;
  model: string;
  maxDocuments: number;
  /** Total bytes of document text per request. */
  maxInputBytes: number;
  maxOutputTokens: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    version: env.SAMU_VERSION || "dev",
    port: integer(env, "PORT", 8080),
    accountsUrl: trimTrailingSlash(url(env, "ACCOUNTS_URL")),
    accountsSummarizerToken: required(env, "ACCOUNTS_SUMMARIZER_TOKEN"),
    mcpToken: required(env, "SUMMARIZER_MCP_TOKEN"),
    upstreamUrl: trimTrailingSlash(url(env, "UPSTREAM_URL")),
    model: required(env, "SUMMARIZER_MODEL"),
    maxDocuments: positive(env, "SUMMARIZER_MAX_DOCUMENTS", 5),
    maxInputBytes: positive(env, "SUMMARIZER_MAX_INPUT_BYTES", 98_304),
    maxOutputTokens: positive(env, "SUMMARIZER_MAX_OUTPUT_TOKENS", 600),
  };
}

function positive(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const value = integer(env, name, fallback);
  if (value < 1) throw new ConfigError(`${name} must be a positive integer`);
  return value;
}
