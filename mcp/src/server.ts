import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  HttpError,
  log,
  pathname as requestPath,
  readBody,
  respondWithError,
  sendError,
  sendJson,
  type Identity,
} from "@samu/server-kit";
import { z } from "zod";
import { search } from "./brave.js";
import { buildIndex, type CapabilityCatalog } from "./capabilities.js";
import type { Config } from "./config.js";
import {
  apiKeyFields,
  oauthConnection,
  type CredentialSource,
} from "./credentials.js";
import { filesSearch, filesSummarize, type FilesContext } from "./files.js";
import { musicFind, type PlexFields } from "./plex.js";
import { weather } from "./weather.js";

/** Which connector's credential each built-in tool needs (docs/phase4-api.md §5). */
export const TOOL_CONNECTORS: Readonly<Record<string, string>> = {
  web_search: "brave",
  get_weather: "pirate_weather",
  music_find: "plex",
  files_search: "constellation",
  files_summarize: "constellation",
};

/** The caller of one request, as proven by its internal token. */
export interface Principal {
  subject: string;
  /** The Authorization header the caller presented, passed on to accounts to resolve credentials. */
  authorization: string;
}

export interface ServerDeps {
  /** Verifies the internal token on every request (docs/phase4-api.md §3.3). */
  verifier: { verify(authorization: string | undefined): Promise<Identity> };
  credentials: CredentialSource;
  /** Replaces `fetch` for the summarizer and the upstream Constellation (tests). */
  fetchFn?: typeof fetch;
  /** Replaces the 5 s per upstream call (tests). */
  upstreamTimeoutMs?: number;
  /** Replaces the 25 s total budget of a files tool call (tests). */
  totalBudgetMs?: number;
}

/**
 * The connectors one request needs resolved: none for the handshake (`initialize`, `ping`, `notifications/*`),
 * which never touches a credential; the called tool's alone for a `tools/call` (so a call asks accounts for one
 * credential, not all); otherwise all (undefined). An unknown tool needs none.
 */
export function connectorsFor(body: unknown): string[] | undefined {
  const request = body as { method?: unknown; params?: { name?: unknown } };
  const method = request?.method;
  if (
    method === "initialize" ||
    method === "ping" ||
    (typeof method === "string" && method.startsWith("notifications/"))
  )
    return [];
  if (method !== "tools/call") return undefined;
  const name = request.params?.name;
  const connector =
    typeof name === "string" && Object.hasOwn(TOOL_CONNECTORS, name)
      ? TOOL_CONNECTORS[name]
      : undefined;
  return connector ? [connector] : [];
}

/** The server's tools and HTTP handler for a given config and catalog. Split from index.ts so tests can build it without listening. */
export function createHandlers(
  config: Config,
  catalog: CapabilityCatalog,
  deps: ServerDeps,
): {
  buildServer: (
    principal: Principal,
    connectors?: readonly string[],
  ) => Promise<McpServer>;
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
} {
  /**
   * The tools this server offers the principal (plan §4b): only those whose connector accounts resolves a
   * credential for. Built per request: the server keeps no state between requests, and credentials live only in
   * the closures of this request's tool handlers.
   * @param connectors Resolve only these connectors; all when omitted.
   */
  async function buildServer(
    principal: Principal,
    connectors?: readonly string[],
  ): Promise<McpServer> {
    const credentials =
      connectors?.length === 0
        ? {}
        : await deps.credentials.resolve(principal.authorization, connectors);
    const server = new McpServer({
      name: "assistant-tools",
      version: config.version,
    });

    let registered = 0;
    const brave = apiKeyFields(
      credentials[TOOL_CONNECTORS.web_search as string],
    );
    if (brave?.apiKey) {
      registerSearch(server, config, brave.apiKey);
      registered++;
    }
    const weatherKey = apiKeyFields(
      credentials[TOOL_CONNECTORS.get_weather as string],
    )?.apiKey;
    if (weatherKey) {
      registerWeather(server, config, weatherKey);
      registered++;
    }
    const plex = apiKeyFields(
      credentials[TOOL_CONNECTORS.music_find as string],
    );
    if (plex?.token && plex.url) {
      registerMusic(server, {
        token: plex.token,
        url: plex.url,
        tlsName: plex.tlsName,
        musicSection: plex.musicSection,
      });
      registered++;
    }
    const constellation = oauthConnection(
      credentials[TOOL_CONNECTORS.files_search as string],
    );
    if (constellation) {
      const files: FilesContext = {
        config,
        credential: constellation,
        authorization: principal.authorization,
        credentials: deps.credentials,
        fetchFn: deps.fetchFn,
        upstreamTimeoutMs: deps.upstreamTimeoutMs,
        totalBudgetMs: deps.totalBudgetMs,
        resolveCredential: async () =>
          oauthConnection(
            (
              await deps.credentials.resolve(principal.authorization, [
                TOOL_CONNECTORS.files_search as string,
              ])
            )[TOOL_CONNECTORS.files_search as string],
          ),
      };
      registerFilesSearch(server, files);
      registered++;
      // Summaries are optional: without a summarizer the model gets share-and-path links only.
      if (config.summarizer) {
        registerFilesSummarize(server, files);
        registered++;
      }
    }

    // The SDK answers tools/list ("Method not found") and builds the index only once some tool has been registered.
    // A caller with no credentials should see an empty list, so register one and remove it again.
    if (registered === 0)
      server
        .registerTool("none", { description: "none" }, () => ({ content: [] }))
        .remove();

    // After the tools: the index reflects what this server instance registered.
    server.registerResource(
      "capability-index",
      "capability://index",
      {
        title: "Capability index",
        description:
          "Capabilities, tool definitions and skills this server offers.",
        mimeType: "application/json",
      },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(await buildIndex(catalog, server)),
          },
        ],
      }),
    );

    return server;
  }

  // Routes: GET /healthz and POST /mcp (Streamable HTTP, stateless, plain JSON responses). Reached only
  // through the auth gateway, which sends an internal token minted by accounts; this server is on the private network.
  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      await route(req, res);
    } catch (e) {
      respondWithError(res, e);
    }
  }

  async function route(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const pathname = requestPath(req);
    if (req.method === "GET" && pathname === "/healthz")
      return sendJson(res, 200, { status: "ok", version: config.version });
    if (req.method !== "POST" || pathname !== "/mcp")
      return sendError(res, new HttpError(404, "Not found"));

    const authorization = req.headers.authorization;
    const identity = await deps.verifier.verify(authorization);

    const raw = await readBody(req, config.maxBodyBytes);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error" },
        id: null,
      });
    }

    const server = await buildServer(
      {
        subject: identity.subject,
        authorization: authorization as string,
      },
      connectorsFor(body),
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    log("request", {
      method: (body as { method?: string }).method,
      status: res.statusCode,
    });
  }

  return { buildServer, handle };
}

function registerSearch(
  server: McpServer,
  config: Config,
  apiKey: string,
): void {
  server.registerTool(
    "web_search",
    {
      title: "Web search",
      description:
        "Search the web for anything current or changing: news, scores, prices, market closes, schedules, opening hours. " +
        "Returns the top pages with title, URL, date, and extracted text. Include the place in the query when it matters.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .describe("What to search for, as a search engine query."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query }) => {
      const started = performance.now();
      const results = await search(config, apiKey, query);
      log("web_search", {
        results: results.length,
        chars: results.reduce((n, r) => n + r.text.length, 0),
        ms: Math.round(performance.now() - started),
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ results }) }],
      };
    },
  );
}

function registerWeather(
  server: McpServer,
  config: Config,
  apiKey: string,
): void {
  server.registerTool(
    "get_weather",
    {
      title: "Weather",
      description:
        "Live weather, including official alerts and rain in the next hour, for a place. Omit day for current conditions " +
        "and the rest of today and tonight. Pass day for one date: its high, low, and hour-by-hour forecast. Pass day and " +
        "end_day for a range, such as a weekend: a summary per day. Forecasts reach 7 days ahead. Use this for every " +
        "weather question instead of web search.",
      inputSchema: {
        place: z
          .string()
          .min(1)
          .describe(
            "A city or place name. When the user doesn't name one, use the user's location from the context.",
          ),
        day: z
          .string()
          .optional()
          .describe(
            "The date asked about, as YYYY-MM-DD, worked out from the current date. Omit it for now, today, or tonight.",
          ),
        end_day: z
          .string()
          .optional()
          .describe(
            "The last date of a range, as YYYY-MM-DD, with day as the first.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ place, day, end_day }) => {
      const started = performance.now();
      const result = await weather(config, apiKey, {
        place,
        day,
        endDay: end_day,
      });
      log("get_weather", {
        alerts: Array.isArray(result.alerts) ? result.alerts.length : 0,
        ms: Math.round(performance.now() - started),
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );
}

function registerMusic(server: McpServer, plex: PlexFields): void {
  server.registerTool(
    "music_find",
    {
      title: "Find music",
      description:
        "Look up what the user asked to play in their own music library, and return the exact names the library uses. " +
        "Not found returns close suggestions.",
      inputSchema: {
        kind: z
          .enum(["album", "song", "artist", "playlist", "genre"])
          .describe("What kind of thing the name is."),
        name: z.string().min(1).describe("The name as the user said it."),
        artist: z
          .string()
          .optional()
          .describe(
            "The artist, when the user named one with an album or song.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ kind, name, artist }) => {
      const started = performance.now();
      const result = await musicFind(plex, { kind, name, artist });
      // Names and queries are the user's listening, so only the outcome is logged.
      log("music_find", {
        kind,
        status: result.status,
        ms: Math.round(performance.now() - started),
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );
}

function registerFilesSearch(server: McpServer, files: FilesContext): void {
  const { filesMaxResults } = files.config;
  server.registerTool(
    "files_search",
    {
      title: "Find files",
      description:
        "Find files in the user's own file shares by name or by text inside them, across all their shares in one call. " +
        `Returns up to ${filesMaxResults} matches as share and path, the first found and in no particular order (not ranked). ` +
        "When truncated is true there are more: use a narrower pattern or name the shares. " +
        "by name: pattern is a glob over file names, such as *.pdf or boiler*. " +
        "by content: pattern is a literal string, case-sensitive; it finds files that contain it, and no file text comes back. " +
        "Tell the user where a file is as its share and file name.",
      inputSchema: {
        pattern: z
          .string()
          .min(1)
          .max(200)
          .describe("A name glob (by name) or a literal string (by content)."),
        by: z
          .enum(["name", "content"])
          .describe("Search file names or file contents."),
        shares: z
          .array(z.string().min(1))
          .max(50)
          .optional()
          .describe("Only these shares. Omit to search all of them."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const result = await filesSearch(files, args);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );
}

function registerFilesSummarize(server: McpServer, files: FilesContext): void {
  const { filesMaxDocuments } = files.config;
  server.registerTool(
    "files_summarize",
    {
      title: "Summarize files",
      description:
        `Summarize up to ${filesMaxDocuments} files, given as share and path from files_search. ` +
        "Returns a short summary of each from the start of the file, with its share and path; truncated means the file goes on past what was summarized. " +
        "Files that aren't text, empty files and directories come back in skipped with a reason. " +
        "Pass question when the user is looking for something specific in the files.",
      inputSchema: {
        files: z
          .array(
            z.object({
              share: z.string().min(1),
              host: z
                .string()
                .min(1)
                .max(255)
                .optional()
                .describe("The host files_search gave with the share, if any."),
              path: z.string().min(1).max(1024),
            }),
          )
          .min(1)
          .describe("The files to summarize, as found by files_search."),
        question: z
          .string()
          .max(500)
          .optional()
          .describe("What the user wants to know about the files."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ files: requested, question }) => {
      const result = await filesSummarize(files, {
        files: requested,
        question: question?.trim() || undefined,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );
}
