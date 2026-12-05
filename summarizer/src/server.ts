import type { IncomingMessage, ServerResponse } from "node:http";
import {
  header,
  HttpError,
  log,
  parseJsonObject,
  pathname as requestPath,
  readBody,
  respondWithError,
  sendError,
  sendJson,
  SERVICE_TOKEN_HEADER,
  tokenMatches,
  type Identity,
  type VirtualKeyCache,
} from "@samu/server-kit";
import type { Config } from "./config.js";
import {
  KeyRejectedError,
  summarize,
  type SummarizeInput,
} from "./summarize.js";

/** Longest question, in characters (docs/phase4-api.md §3a). */
export const MAX_QUESTION_CHARS = 500;
export const MAX_ID_CHARS = 64;
export const MAX_LABEL_CHARS = 512;

export interface ServerDeps {
  /** Verifies the internal token on every request (docs/phase4-api.md §3.3). */
  verifier: { verify(authorization: string | undefined): Promise<Identity> };
  virtualKeys: Pick<VirtualKeyCache, "get" | "drop">;
  fetchFn?: typeof fetch;
}

/** The HTTP handler for a given config. Split from index.ts so tests can build it without listening. */
export function createHandler(
  config: Config,
  deps: ServerDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  // What a valid request can hold: the text, plus each document's id and label, plus the question. JSON escaping
  // turns one byte into at most six (`\u00XX` for a control character), so every field gets that room; the byte
  // limit proper is checked on the parsed text. 64 KiB covers the JSON structure itself.
  const maxBodyBytes =
    6 *
      (config.maxInputBytes +
        config.maxDocuments * (MAX_ID_CHARS + MAX_LABEL_CHARS) +
        MAX_QUESTION_CHARS) +
    64 * 1024;

  // Routes: GET /healthz and POST /summarize. Reached only by the MCP service, on a private network.
  return async (req, res) => {
    try {
      const pathname = requestPath(req);
      if (req.method === "GET" && pathname === "/healthz")
        return sendJson(res, 200, { status: "ok", version: config.version });
      if (req.method !== "POST" || pathname !== "/summarize")
        return sendError(res, new HttpError(404, "Not found"));

      if (!tokenMatches(header(req, SERVICE_TOKEN_HEADER), config.mcpToken))
        throw new HttpError(401, "Invalid service token");

      // Limits come before the internal token check and everything after it, so an oversized request costs no
      // accounts or Bifrost call. The service token has already shown the caller is the MCP service.
      const input = parseInput(
        parseJsonObject(await readBody(req, maxBodyBytes)),
        config,
      );
      const bytes = input.documents.reduce(
        (n, d) => n + Buffer.byteLength(d.text),
        0,
      );
      if (bytes > config.maxInputBytes) throw tooLarge();

      const authorization = header(req, "authorization");
      const { subject } = await deps.verifier.verify(authorization);
      const started = performance.now();
      const virtualKey = await deps.virtualKeys.get(
        subject,
        authorization as string,
      );
      let result;
      try {
        result = await summarize(
          {
            upstreamUrl: config.upstreamUrl,
            model: config.model,
            maxOutputTokens: config.maxOutputTokens,
            fetchFn: deps.fetchFn,
          },
          virtualKey,
          input,
        );
      } catch (e) {
        if (e instanceof KeyRejectedError) deps.virtualKeys.drop(subject);
        throw e;
      }
      log("summarize", {
        subject,
        documents: input.documents.length,
        bytes,
        ms: Math.round(performance.now() - started),
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
      });
      sendJson(res, 200, { summaries: result.summaries });
    } catch (e) {
      respondWithError(res, e);
    }
  };
}

function tooLarge(): HttpError {
  return new HttpError(413, "Request too large", {}, "payload_too_large");
}

function invalid(message: string): HttpError {
  return new HttpError(400, message);
}

/**
 * Checks the request's shape and counts (docs/phase4-api.md §3a).
 * @throws HttpError 400 `invalid_body` for a malformed request, 413 `payload_too_large` for one over the count or
 *   length limits. The byte limit on the text is the caller's check.
 */
function parseInput(body: unknown, config: Config): SummarizeInput {
  const { question, documents } = body as {
    question?: unknown;
    documents?: unknown;
  };
  if (question !== undefined && typeof question !== "string")
    throw invalid("question must be a string");
  if (question !== undefined && question.length > MAX_QUESTION_CHARS)
    throw tooLarge();
  if (!Array.isArray(documents) || documents.length === 0)
    throw invalid("documents must be a non-empty list");
  if (documents.length > config.maxDocuments) throw tooLarge();

  const ids = new Set<string>();
  const parsed = (documents as unknown[]).map((entry) => {
    const { id, label, text, truncated } = (entry ?? {}) as Record<
      string,
      unknown
    >;
    if (
      typeof id !== "string" ||
      typeof label !== "string" ||
      typeof text !== "string" ||
      typeof truncated !== "boolean" ||
      text.trim() === "" ||
      id === "" ||
      ids.has(id)
    )
      throw invalid(
        "each document needs a unique id, label, non-empty text and truncated",
      );
    if (id.length > MAX_ID_CHARS || label.length > MAX_LABEL_CHARS)
      throw tooLarge();
    ids.add(id);
    return { id, label, text, truncated };
  });
  return { question: question || undefined, documents: parsed };
}
