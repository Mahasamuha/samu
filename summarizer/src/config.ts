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

const MIN_SERVICE_TOKEN_LENGTH = 32;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const accountsSummarizerToken = required(env, "ACCOUNTS_SUMMARIZER_TOKEN");
  const mcpToken = required(env, "SUMMARIZER_MCP_TOKEN");
  // The two tokens guard different doors (accounts' virtual-key route, and this service's /summarize); one value
  // for both would let a holder of either use the other.
  if (mcpToken.length < MIN_SERVICE_TOKEN_LENGTH)
    throw new ConfigError(
      `SUMMARIZER_MCP_TOKEN must be at least ${MIN_SERVICE_TOKEN_LENGTH} characters`,
    );
  if (mcpToken === accountsSummarizerToken)
    throw new ConfigError(
      "SUMMARIZER_MCP_TOKEN and ACCOUNTS_SUMMARIZER_TOKEN must differ",
    );
  return {
    version: env.SAMU_VERSION || "dev",
    port: integer(env, "PORT", 8080),
    accountsUrl: trimTrailingSlash(url(env, "ACCOUNTS_URL")),
    accountsSummarizerToken,
    mcpToken,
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
