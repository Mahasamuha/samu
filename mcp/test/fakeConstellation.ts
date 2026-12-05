import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

/** What a fake tool handler returns: data, or `{ error }` for an `isError` result like Constellation's. */
export type FakeReply = Record<string, unknown> | { error: string };
export type FakeHandler = (
  args: Record<string, unknown>,
) => FakeReply | Promise<FakeReply>;

export const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * An in-process stand-in for Constellation's MCP endpoint: the SDK's own `McpServer` on an ephemeral port, stateless
 * and answering with SSE like the real one. Tool schemas copy Constellation's (no `limit`, no `max_bytes`), so
 * the SDK strips unknown arguments the way the real server does. Each tool's reply is set per test.
 */
export class FakeConstellation {
  /** Arguments as the handlers received them, after the SDK's schema parse. */
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  /** Arguments as sent on the wire, before any schema parse. */
  wire: Array<{ tool: string; args: Record<string, unknown> }> = [];
  /** The Authorization header of every request. */
  authorizations: Array<string | undefined> = [];
  handlers = new Map<string, FakeHandler>();
  /** Answer every request with this HTTP status. */
  failAll: number | undefined;
  /** Answer `tools/call` requests with this HTTP status (the handshake succeeds). */
  failToolCalls: number | undefined;
  /**
   * Answer `tools/call` for these tools with an HTTP status, only when the call's `share` argument matches (or
   * for every share when the entry has no `share`): the handshake and other tools succeed.
   */
  failTools: Array<{ tool: string; status: number; share?: string }> = [];
  /** Answer every request with a 307 to this URL. */
  redirectTo: string | undefined;

  private constructor(
    private readonly http: Server,
    readonly url: string,
  ) {}

  static async start(): Promise<FakeConstellation> {
    const self: { fake?: FakeConstellation } = {};
    const http = createServer((req, res) => void self.fake?.handle(req, res));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const { port } = http.address() as AddressInfo;
    self.fake = new FakeConstellation(http, `http://127.0.0.1:${port}/mcp`);
    return self.fake;
  }

  async stop(): Promise<void> {
    this.http.closeAllConnections();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  reset(): void {
    this.calls = [];
    this.wire = [];
    this.authorizations = [];
    this.handlers = new Map();
    this.failAll = undefined;
    this.failToolCalls = undefined;
    this.failTools = [];
    this.redirectTo = undefined;
  }

  on(tool: string, handler: FakeHandler): void {
    this.handlers.set(tool, handler);
  }

  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    this.authorizations.push(req.headers.authorization);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body: unknown = raw ? JSON.parse(raw) : undefined;
    const message = body as
      | {
          method?: string;
          params?: { name?: string; arguments?: { share?: string } };
        }
      | undefined;
    const isToolCall = message?.method === "tools/call";
    if (isToolCall)
      this.wire.push({
        tool: message?.params?.name as string,
        args: message?.params?.arguments ?? {},
      });
    if (this.redirectTo !== undefined) {
      res.writeHead(307, { location: this.redirectTo });
      res.end();
      return;
    }
    const toolArgs = message?.params?.arguments;
    const failing = this.failTools.find(
      (f) =>
        isToolCall &&
        f.tool === message?.params?.name &&
        (f.share === undefined || f.share === toolArgs?.share),
    );
    const status =
      this.failAll ??
      (isToolCall ? (this.failToolCalls ?? failing?.status) : undefined);
    if (status !== undefined) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end('{"error":"leaked-upstream-detail /private/path"}');
      return;
    }
    const server = this.buildServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  private buildServer(): McpServer {
    const server = new McpServer({ name: "fake-constellation", version: "0" });
    const share = z.string();
    const host = z.string().optional();
    const shapes: Record<string, z.ZodRawShape> = {
      list_shares: { host },
      find_files: {
        share,
        pattern: z.string(),
        relative_path: z.string().optional(),
        type: z.enum(["glob", "regex"]).optional(),
        host,
      },
      grep_files: {
        share,
        pattern: z.string(),
        relative_path: z.string().optional(),
        file_glob: z.string().optional(),
        type: z.enum(["literal", "regex"]).optional(),
        host,
      },
      file_info: { share, relative_path: z.string(), host },
      read_file: {
        share,
        relative_path: z.string(),
        start_line: z.number().int().optional(),
        end_line: z.number().int().optional(),
        host,
      },
      // Not on the allowlist: a call to it would be a bug in the MCP service.
      write_file: { share, relative_path: z.string(), content: z.string() },
      list_directory: { share, relative_path: z.string().optional() },
    };
    for (const [name, shape] of Object.entries(shapes)) {
      server.registerTool(
        name,
        { inputSchema: shape },
        async (args: Record<string, unknown>) => {
          this.calls.push({ tool: name, args });
          const reply = (await this.handlers.get(name)?.(args)) ?? {};
          if ("error" in reply && typeof reply.error === "string")
            return {
              isError: true,
              content: [{ type: "text" as const, text: reply.error }],
            };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(reply) }],
            structuredContent: reply,
          };
        },
      );
    }
    return server;
  }
}
