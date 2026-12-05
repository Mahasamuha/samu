import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { OAuthCredential } from "./credentials.js";

/** The upstream rejected the access token (HTTP 401). Accounts decides whether the connection is dead. */
export class UpstreamUnauthorized extends Error {}

/**
 * Any other failure to get an answer: unreachable, timed out, a response over the ceiling, a malformed reply, a
 * tool the allowlist doesn't cover. The message is ours; upstream error text is never carried here, because it can
 * hold paths and file names.
 */
export class UpstreamFailure extends Error {
  constructor(
    message: string,
    readonly timedOut = false,
  ) {
    super(message);
  }
}

/** The upstream tool ran and reported an error (a directory, a file past its size cap, a share that went away). */
export class UpstreamToolError extends Error {}

/** A response body passed the ceiling. */
export class ResponseTooLarge extends Error {}

/**
 * `base` with a ceiling on every response body: the stream errors once it passes `maxBytes`, so one huge line
 * can't be buffered whole. The upstream is untrusted.
 */
export function ceilingFetch(
  base: typeof fetch,
  maxBytes: number,
): typeof fetch {
  return async (input, init) => {
    // A redirect is a failure: the target is never contacted, and the bearer never leaves for another URL.
    const response = await base(input, { ...init, redirect: "error" });
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw new ResponseTooLarge("Response over the ceiling");
    }
    if (!response.body) return response;
    let seen = 0;
    const limited = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > maxBytes)
            controller.error(new ResponseTooLarge("Response over the ceiling"));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(limited, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

export interface ConstellationOptions {
  credential: OAuthCredential;
  /** Ceiling on one upstream response body, in bytes. */
  maxResponseBytes: number;
  fetchFn?: typeof fetch;
}

/**
 * One MCP client session to the person's Constellation, for one request. Only the tools in the credential's
 * allowlist can be called. Close it when the request is done.
 */
export class Constellation {
  private constructor(
    private readonly client: Client,
    private readonly allowed: ReadonlySet<string>,
  ) {}

  /**
   * Connects with the person's access token (no `authProvider`: a 401 is reported, never negotiated).
   * @throws UpstreamUnauthorized, UpstreamFailure.
   */
  static async open(
    options: ConstellationOptions,
    timeoutMs: number,
  ): Promise<Constellation> {
    const { credential } = options;
    const transport = new StreamableHTTPClientTransport(
      new URL(credential.upstreamUrl),
      {
        requestInit: {
          headers: { authorization: `Bearer ${credential.accessToken}` },
        },
        fetch: ceilingFetch(
          options.fetchFn ?? globalThis.fetch,
          options.maxResponseBytes,
        ),
      },
    );
    const client = new Client({ name: "samu-files", version: "0" });
    try {
      await client.connect(transport, {
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      await client.close().catch(() => undefined);
      throw classify(e);
    }
    return new Constellation(client, new Set(credential.tools));
  }

  /**
   * Calls an allowlisted upstream tool and returns its result object.
   * @throws UpstreamUnauthorized, UpstreamToolError, UpstreamFailure.
   */
  async call(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (!this.allowed.has(tool))
      throw new UpstreamFailure("Upstream tool is not allowed");
    let result;
    try {
      result = await this.client.callTool(
        { name: tool, arguments: args },
        undefined,
        { signal: AbortSignal.timeout(timeoutMs) },
      );
    } catch (e) {
      throw classify(e);
    }
    if (result.isError) throw new UpstreamToolError("Upstream tool error");
    const structured = result.structuredContent;
    if (structured && typeof structured === "object")
      return structured as Record<string, unknown>;
    const text = (result.content as Array<{ type: string; text?: string }>)?.[0]
      ?.text;
    try {
      const parsed: unknown = JSON.parse(text ?? "");
      if (parsed && typeof parsed === "object")
        return parsed as Record<string, unknown>;
    } catch {
      // Falls through to the failure below.
    }
    throw new UpstreamFailure("Upstream result is not an object");
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }
}

function classify(e: unknown): Error {
  if (
    e instanceof UnauthorizedError ||
    (e instanceof StreamableHTTPError && e.code === 401)
  )
    return new UpstreamUnauthorized("Upstream rejected the token");
  // The SDK reports a call that hit its abort signal as a request timeout; a raw abort is the same thing.
  const timedOut =
    (e instanceof McpError &&
      e.code === (ErrorCode.RequestTimeout as number)) ||
    (e instanceof Error &&
      (e.name === "TimeoutError" || e.name === "AbortError"));
  return new UpstreamFailure("Upstream request failed", timedOut);
}
