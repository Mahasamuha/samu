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
  /** Base URL of the accounts service, which hands out each person's provider keys and verifies nothing else here. */
  accountsUrl: string;
  /** Sent as `x-samu-service-token` to accounts; must equal accounts' ACCOUNTS_MCP_TOKEN. */
  accountsMcpToken: string;
  /** Country code Brave ranks results for. */
  searchCountry: string;
  /** Budget for one search result's text; about 4 characters per token. */
  searchMaxChars: number;
  /** Pages per search result; each gets an equal share of the text budget. */
  searchMaxPages: number;
  weatherUnits: "us" | "si" | "ca" | "uk";
  maxBodyBytes: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    version: env.SAMU_VERSION || "dev",
    port: integer(env, "PORT", 8080),
    accountsUrl: trimTrailingSlash(url(env, "ACCOUNTS_URL")),
    accountsMcpToken: required(env, "ACCOUNTS_MCP_TOKEN"),
    searchCountry: env.SEARCH_COUNTRY || "us",
    searchMaxChars: integer(env, "SEARCH_MAX_CHARS", 24_000),
    searchMaxPages: integer(env, "SEARCH_MAX_PAGES", 8),
    weatherUnits: units(env, "WEATHER_UNITS", "us"),
    maxBodyBytes: integer(env, "MAX_BODY_BYTES", 64 * 1024),
  };
}

function units(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: Config["weatherUnits"],
): Config["weatherUnits"] {
  const value = env[name] || fallback;
  if (value !== "us" && value !== "si" && value !== "ca" && value !== "uk")
    throw new ConfigError(`${name} must be us, si, ca or uk`);
  return value;
}
