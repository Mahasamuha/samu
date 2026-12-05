import { BlockList, isIP } from "node:net";
import { HttpError } from "@samu/server-kit";

/** One input of an `api_key` connector. Every field is write-only: it is never echoed back. */
export interface Field {
  name: string;
  label: string;
  secret: boolean;
  required: boolean;
}

export type Auth =
  | { kind: "none" }
  | { kind: "api_key"; fields: Field[] }
  | {
      kind: "oauth_mcp";
      /** Env var holding the upstream MCP URL; the connector is unavailable when it is unset. */
      upstreamUrlEnv: string;
      scopes: string[];
      /** Pass-through connectors only; an adapter connector's capability is in capabilities/capabilities.json. */
      capability?: {
        id: string;
        title: string;
        description: string;
        load: "eager" | "lazy";
      };
      tools: Record<string, { readOnlyHint: boolean; confirmation?: string }>;
    };

export interface Connector {
  id: string;
  name: string;
  /** Where the credential is used: by Bifrost (never returned by resolve) or by the MCP service. */
  target: "llm" | "mcp";
  auth: Auth;
}

const apiKeyField: Field = {
  name: "apiKey",
  label: "API key",
  secret: true,
  required: true,
};

/** The connectors this deployment knows. Changing it is a reviewed code change (docs/phase4-api.md §5). */
export const CATALOG: readonly Connector[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    target: "llm",
    auth: { kind: "api_key", fields: [apiKeyField] },
  },
  {
    id: "brave",
    name: "Brave Search",
    target: "mcp",
    auth: { kind: "api_key", fields: [apiKeyField] },
  },
  {
    id: "pirate_weather",
    name: "Pirate Weather",
    target: "mcp",
    auth: { kind: "api_key", fields: [apiKeyField] },
  },
  {
    id: "plex",
    name: "Plex",
    target: "mcp",
    auth: {
      kind: "api_key",
      fields: [
        { name: "token", label: "Plex token", secret: true, required: true },
        { name: "url", label: "Server URL", secret: false, required: true },
        {
          name: "tlsName",
          label: "Certificate name",
          secret: false,
          required: false,
        },
        {
          name: "musicSection",
          label: "Music library",
          secret: false,
          required: false,
        },
      ],
    },
  },
  {
    id: "constellation",
    name: "Constellation",
    target: "mcp",
    auth: {
      kind: "oauth_mcp",
      upstreamUrlEnv: "CONSTELLATION_MCP_URL",
      // `relay` is the narrowest scope that lets Samu use the person's files through MCP tools; the server has no
      // read-only scope, so the tool allowlist below is what keeps Samu read-only. `offline_access` is for a
      // refresh token. Never `admin` or `register` (docs/phase4-notes.md, V3).
      scopes: ["relay", "offline_access"],
      // An adapter connector (docs/phase4-api.md §5): the MCP service's own `files_search` and `files_summarize`
      // call these upstream tools, and their capability is in capabilities/capabilities.json. Read-only on purpose
      // (docs/phase4-plan.md §2, §5): the write tools, delete, move, copy, list_directory and list_hosts are left
      // out, and no entry carries a read-back confirmation template.
      tools: {
        list_shares: { readOnlyHint: true },
        find_files: { readOnlyHint: true },
        grep_files: { readOnlyHint: true },
        file_info: { readOnlyHint: true },
        read_file: { readOnlyHint: true },
      },
    },
  },
];

export function getConnector(id: string): Connector | undefined {
  return CATALOG.find((connector) => connector.id === id);
}

/** Only API keys can be granted; OAuth connections never are (docs/phase4-plan.md §2). */
export function isShareable(connector: Connector): boolean {
  return connector.auth.kind === "api_key";
}

/** Longest accepted value for one field (docs/phase4-api.md §2). */
export const MAX_FIELD_LENGTH = 4096;

/** A client-supplied field name is only repeated back when it is short and plain; anything else could be a pasted secret. */
const SAFE_NAME = /^[A-Za-z0-9_]{1,64}$/;

/**
 * Validates and normalizes the `fields` of a credential write against the connector's catalog entry: names are
 * the catalog's camelCase names, every required field is present, values are strings, trimmed, at most 4096
 * characters. An optional field left blank is dropped. Messages name a field, never a value.
 * @throws HttpError 400 `invalid_fields`.
 */
export function validateFields(
  connector: Connector,
  raw: unknown,
): Record<string, string> {
  if (connector.auth.kind !== "api_key")
    throw new Error(`${connector.id} has no fields`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw invalidFields("fields must be an object");
  const input = raw as Record<string, unknown>;
  const known = new Set(connector.auth.fields.map((field) => field.name));
  for (const name of Object.keys(input))
    if (!known.has(name))
      throw invalidFields(
        SAFE_NAME.test(name) ? `Unknown field: ${name}` : "Unknown field",
      );

  const fields: Record<string, string> = {};
  for (const field of connector.auth.fields) {
    const value = input[field.name];
    if (value !== undefined && typeof value !== "string")
      throw invalidFields(`Field ${field.name} must be a string`);
    const trimmed = value?.trim() ?? "";
    if (trimmed === "") {
      if (field.required)
        throw invalidFields(`Field ${field.name} is required`);
      continue;
    }
    if (trimmed.length > MAX_FIELD_LENGTH)
      throw invalidFields(
        `Field ${field.name} is longer than ${MAX_FIELD_LENGTH} characters`,
      );
    validateValue(connector, field, trimmed);
    fields[field.name] = trimmed;
  }
  return fields;
}

/** An Anthropic key is stored as a literal; `sk-ant-` followed by at least 20 key characters. */
const ANTHROPIC_KEY = /^sk-ant-[A-Za-z0-9_-]{20,}$/;

/**
 * Checks on one trimmed, non-empty value. No value may be an `env.` reference: Bifrost's admin API resolves a
 * provider key value of `env.<NAME>` from its own environment, which would let a caller read Bifrost's secrets.
 * Messages name the field, never the value.
 */
function validateValue(
  connector: Connector,
  field: Field,
  value: string,
): void {
  if (/^env\./i.test(value))
    throw invalidFields(`Field ${field.name} must be a literal value`);
  if (connector.id === "anthropic" && field.name === "apiKey") {
    if (!ANTHROPIC_KEY.test(value))
      throw invalidFields(`Field ${field.name} is not an Anthropic API key`);
  }
  if (connector.id === "plex" && field.name === "url" && !isPlexUrl(value))
    throw invalidFields(
      `Field ${field.name} must be the https address of your Plex server`,
    );
}

/** Addresses a Plex URL may not point at: this machine and link-local ones (cloud metadata lives there). */
const FORBIDDEN_ADDRESSES = new BlockList();
FORBIDDEN_ADDRESSES.addSubnet("0.0.0.0", 8, "ipv4");
FORBIDDEN_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
FORBIDDEN_ADDRESSES.addSubnet("169.254.0.0", 16, "ipv4");
FORBIDDEN_ADDRESSES.addAddress("::", "ipv6");
FORBIDDEN_ADDRESSES.addAddress("::1", "ipv6");
FORBIDDEN_ADDRESSES.addSubnet("fe80::", 10, "ipv6");

/**
 * Whether `value` is a URL the MCP service may fetch for Plex: https, a bare origin (no credentials, query,
 * fragment or path), and not loopback, link-local or unspecified. Private LAN addresses are allowed, since the
 * person's server is usually on one. A host name is not resolved, so one that points at a forbidden address
 * gets through; this check narrows the SSRF surface, it doesn't close it.
 */
function isPlexUrl(value: string): boolean {
  if (/[?#]/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.pathname !== "/" && url.pathname !== "") return false;
  // `hostname` is bracketed for IPv6 and already normalized for numeric IPv4 forms (`0x7f.1` -> `127.0.0.1`).
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "") return false;
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  const family = isIP(host);
  return (
    family === 0 ||
    !FORBIDDEN_ADDRESSES.check(host, family === 4 ? "ipv4" : "ipv6")
  );
}

function invalidFields(message: string): HttpError {
  return new HttpError(400, message, {}, "invalid_fields");
}
