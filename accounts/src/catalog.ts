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
