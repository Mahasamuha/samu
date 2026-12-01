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
      capability: {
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

/** Ids match this everywhere they appear: catalog, routes, database (docs/phase4-api.md §1). */
export const CONNECTOR_ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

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
      // The authorization server's scopes are chosen with the connect flow; none are requested until then.
      scopes: [],
      capability: {
        id: "files",
        title: "Files",
        description: "Read and write the user's files and notes.",
        load: "lazy",
      },
      // delete, move, copy and list_hosts are left out on purpose (docs/phase4-plan.md §5).
      tools: {
        list_shares: { readOnlyHint: true },
        list_directory: { readOnlyHint: true },
        read_file: { readOnlyHint: true },
        find_files: { readOnlyHint: true },
        grep_files: { readOnlyHint: true },
        file_info: { readOnlyHint: true },
        write_file: { readOnlyHint: false, confirmation: "Write to {path}?" },
        edit_file: { readOnlyHint: false, confirmation: "Edit {path}?" },
        create_directory: {
          readOnlyHint: false,
          confirmation: "Create the folder {path}?",
        },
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
    fields[field.name] = trimmed;
  }
  return fields;
}

function invalidFields(message: string): HttpError {
  return new HttpError(400, message, {}, "invalid_fields");
}
