import { log, SERVICE_TOKEN_HEADER } from "@samu/server-kit";
import type { Config } from "./config.js";
import {
  Constellation,
  UpstreamFailure,
  UpstreamToolError,
  UpstreamUnauthorized,
} from "./constellation.js";
import type { CredentialSource, OAuthCredential } from "./credentials.js";

/**
 * The files tools (docs/phase4-api.md §5): `files_search` and `files_summarize`, backed by the person's Constellation.
 * File text goes only to the summarizer, never back to the assistant's model. Logs carry connector, operation,
 * status, `ms` and counts; never patterns, paths, file text or summaries.
 */

/** A failure whose message is safe for the model: the SDK turns it into an `isError` result. */
export class FilesError extends Error {}

export const RECONNECT_MESSAGE =
  "Your Constellation connection needs to be reconnected.";
const UNAVAILABLE_MESSAGE = "Constellation is unavailable right now.";
const NO_MODEL_ACCESS_MESSAGE =
  "Your account has no model access for summaries.";
const SUMMARY_UNAVAILABLE_MESSAGE = "Summaries are unavailable right now.";

const CONNECTOR = "constellation";
/** Default for `FilesContext.upstreamTimeoutMs`. */
const UPSTREAM_TIMEOUT_MS = 5_000;
/** The summarizer's own upstream call is 20 s (docs/phase4-api.md §3a). */
const SUMMARIZER_TIMEOUT_MS = 30_000;
const MAX_LINES_PER_FILE = 3;
const MAX_LINE_CHARS = 200;
const MAX_PATH_CHARS = 1024;
const MAX_LABEL_CHARS = 512;
const MAX_SUMMARY_CHARS = 2000;

export interface FilesContext {
  config: Pick<
    Config,
    | "filesMaxResults"
    | "filesMaxDocuments"
    | "filesMaxDocumentBytes"
    | "summarizer"
  >;
  credential: OAuthCredential;
  /** The internal token the caller presented: sent to accounts and to the summarizer, which each verify it. */
  authorization: string;
  credentials: Pick<CredentialSource, "markNeedsReconnect">;
  fetchFn?: typeof fetch;
  /** Per upstream call, and for connecting; tests shorten it. */
  upstreamTimeoutMs?: number;
}

/** `host` is present only when Constellation's `list_shares` reported one for the share. */
export interface SearchResult {
  share: string;
  host?: string;
  path: string;
  lines?: Array<{ line: number; text: string }>;
}

export interface SearchOutcome {
  results: SearchResult[];
  truncated: boolean;
  seen: number;
  skippedShares: Array<{ share: string; reason: string }>;
}

export interface SummarizeOutcome {
  documents: Array<{
    share: string;
    host?: string;
    path: string;
    summary: string;
    truncated: boolean;
  }>;
  skipped: Array<{
    share: string;
    host?: string;
    path: string;
    reason: string;
  }>;
}

interface Share {
  share: string;
  host: string | undefined;
}

/** Every upstream response passes through a ceiling of this many bytes (docs/phase4-api.md §5). */
export function responseCeiling(documentBytes: number): number {
  return Math.max(4 * documentBytes + 64 * 1024, 256 * 1024);
}

function timeoutOf(ctx: FilesContext): number {
  return ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
}

/** Opens one Constellation session for the operation, closes it after, and maps upstream failures to `FilesError`. */
async function withConstellation<T>(
  ctx: FilesContext,
  operation: string,
  run: (upstream: Constellation) => Promise<T>,
): Promise<T> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  let upstream: Constellation | undefined;
  try {
    upstream = await Constellation.open(
      {
        credential: ctx.credential,
        maxResponseBytes: responseCeiling(ctx.config.filesMaxDocumentBytes),
        fetchFn: ctx.fetchFn,
      },
      timeoutOf(ctx),
    );
    return await run(upstream);
  } catch (e) {
    if (e instanceof FilesError) throw e;
    if (e instanceof UpstreamUnauthorized) {
      log(operation, {
        connector: CONNECTOR,
        status: "unauthorized",
        ms: ms(),
      });
      await ctx.credentials.markNeedsReconnect(ctx.authorization, CONNECTOR);
      throw new FilesError(RECONNECT_MESSAGE);
    }
    log(operation, {
      connector: CONNECTOR,
      status: e instanceof UpstreamFailure && e.timedOut ? "timeout" : "failed",
      ms: ms(),
    });
    throw new FilesError(UNAVAILABLE_MESSAGE);
  } finally {
    await upstream?.close();
  }
}

/**
 * Searches the person's shares, in parallel, for a file name glob or a literal string in contents. Results are
 * joined in share order and cut to the first `filesMaxResults`; Constellation gives no ranking.
 */
export async function filesSearch(
  ctx: FilesContext,
  args: { pattern: string; by: "name" | "content"; shares?: string[] },
): Promise<SearchOutcome> {
  const started = performance.now();
  const outcome = await withConstellation(ctx, "files_search", async (up) => {
    const known = await listShares(up, timeoutOf(ctx));
    const skippedShares: SearchOutcome["skippedShares"] = [];
    let targets = known;
    if (args.shares && args.shares.length > 0) {
      targets = [];
      for (const name of new Set(args.shares)) {
        const found = known.filter((s) => s.share === name);
        if (found.length === 0)
          skippedShares.push({ share: name, reason: "unknown" });
        targets.push(...found);
      }
    }

    const settled = await Promise.allSettled(
      targets.map((target) =>
        searchShare(up, ctx.config, target, args, timeoutOf(ctx)),
      ),
    );
    const found: SearchResult[] = [];
    let upstreamTruncated = false;
    settled.forEach((result, i) => {
      const share = targets[i]?.share as string;
      if (result.status === "fulfilled") {
        found.push(...result.value.results);
        upstreamTruncated ||= result.value.truncated;
        return;
      }
      if (result.reason instanceof UpstreamUnauthorized) throw result.reason;
      const timedOut =
        result.reason instanceof UpstreamFailure && result.reason.timedOut;
      skippedShares.push({
        share,
        reason: timedOut ? "timeout" : "unavailable",
      });
    });

    const results = found.slice(0, ctx.config.filesMaxResults);
    return {
      results,
      truncated: upstreamTruncated || found.length > results.length,
      seen: found.length,
      skippedShares,
    } satisfies SearchOutcome;
  });
  log("files_search", {
    connector: CONNECTOR,
    status: "ok",
    by: args.by,
    results: outcome.results.length,
    seen: outcome.seen,
    skipped: outcome.skippedShares.length,
    ms: Math.round(performance.now() - started),
  });
  return outcome;
}

async function searchShare(
  up: Constellation,
  config: Pick<Config, "filesMaxResults">,
  target: Share,
  args: { pattern: string; by: "name" | "content" },
  timeoutMs: number,
): Promise<{ results: SearchResult[]; truncated: boolean }> {
  const common = {
    share: target.share,
    ...(target.host ? { host: target.host } : {}),
    pattern: args.pattern,
    // Constellation may not apply `limit` yet; unknown arguments are ignored, and the cut below holds either way.
    limit: config.filesMaxResults,
  };
  if (args.by === "name") {
    const reply = await up.call(
      "find_files",
      { ...common, type: "glob" },
      timeoutMs,
    );
    const matches = Array.isArray(reply.matches) ? reply.matches : [];
    const results = matches
      .filter(isShortString)
      .map((path) => ({ share: target.share, ...hostOf(target), path }));
    return {
      results: results.slice(0, config.filesMaxResults),
      truncated:
        reply.truncated === true || results.length > config.filesMaxResults,
    };
  }
  const reply = await up.call(
    "grep_files",
    { ...common, type: "literal" },
    timeoutMs,
  );
  const entries = Array.isArray(reply.results) ? reply.results : [];
  const results: SearchResult[] = [];
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry) || !isShortString(entry.file)) continue;
    const lines = (Array.isArray(entry.matches) ? entry.matches : [])
      .filter(isRecord)
      .filter((m) => typeof m.line === "number" && typeof m.text === "string")
      .slice(0, MAX_LINES_PER_FILE)
      .map((m) => ({
        line: m.line as number,
        text: (m.text as string).slice(0, MAX_LINE_CHARS),
      }));
    results.push({
      share: target.share,
      ...hostOf(target),
      path: entry.file,
      ...(lines.length > 0 ? { lines } : {}),
    });
  }
  return {
    results: results.slice(0, config.filesMaxResults),
    truncated:
      reply.truncated === true || results.length > config.filesMaxResults,
  };
}

type Excerpt =
  | { kind: "text"; text: string; truncated: boolean }
  | { kind: "skip"; reason: string };

/**
 * Fetches the first bytes of up to `filesMaxDocuments` files and has the summarizer write a summary of each.
 * Directories, files that aren't text and empty files are skipped with a reason and never sent.
 */
export async function filesSummarize(
  ctx: FilesContext,
  args: {
    files: Array<{ share: string; host?: string; path: string }>;
    question?: string;
  },
): Promise<SummarizeOutcome> {
  const started = performance.now();
  const outcome = await withConstellation(
    ctx,
    "files_summarize",
    async (up) => {
      const known = await listShares(up, timeoutOf(ctx));
      const chosen = args.files.slice(0, ctx.config.filesMaxDocuments);
      const skipped: SummarizeOutcome["skipped"] = args.files
        .slice(ctx.config.filesMaxDocuments)
        .map(({ share, host, path }) => ({
          share,
          ...(host ? { host } : {}),
          path,
          reason: "over_limit",
        }));

      // What each file is reported as: the host `list_shares` gave its share, else the one the caller named.
      const located = chosen.map((file) => {
        const resolved = resolveShare(known, file.share, file.host);
        const host = resolved.target?.host ?? file.host;
        return {
          resolved,
          link: {
            share: file.share,
            ...(host ? { host } : {}),
            path: file.path,
          },
        };
      });
      const excerpts = await Promise.all(
        located.map(({ resolved, link }) =>
          resolved.target
            ? fetchExcerpt(
                up,
                ctx.config,
                resolved.target,
                link.path,
                timeoutOf(ctx),
              )
            : Promise.resolve<Excerpt>({
                kind: "skip",
                reason: resolved.reason,
              }),
        ),
      );
      const documents: Array<{
        id: string;
        label: string;
        text: string;
        truncated: boolean;
      }> = [];
      const sent: Array<{ share: string; host?: string; path: string }> = [];
      excerpts.forEach((excerpt, i) => {
        const file = (located[i] as (typeof located)[number]).link;
        if (excerpt.kind === "skip") {
          skipped.push({ ...file, reason: excerpt.reason });
          return;
        }
        documents.push({
          id: String(sent.length),
          label: `${file.share}/${file.path}`.slice(0, MAX_LABEL_CHARS),
          text: excerpt.text,
          truncated: excerpt.truncated,
        });
        sent.push(file);
      });

      const summaries =
        documents.length === 0
          ? new Map<string, string>()
          : await summarize(ctx, documents, args.question);
      const summarized: SummarizeOutcome["documents"] = [];
      sent.forEach((file, i) => {
        const summary = summaries.get(String(i));
        if (summary === undefined) {
          skipped.push({ ...file, reason: "no_summary" });
          return;
        }
        summarized.push({
          ...file,
          summary,
          truncated: (documents[i] as { truncated: boolean }).truncated,
        });
      });
      return { documents: summarized, skipped } satisfies SummarizeOutcome;
    },
  );
  log("files_summarize", {
    connector: CONNECTOR,
    status: "ok",
    requested: args.files.length,
    summarized: outcome.documents.length,
    skipped: outcome.skipped.length,
    ms: Math.round(performance.now() - started),
  });
  return outcome;
}

/**
 * The share a file named. With a host, the share on that host; without one, the share by name alone, which is
 * ambiguous when two hosts expose the same name: that is reported, never guessed.
 */
function resolveShare(
  known: Share[],
  share: string,
  host: string | undefined,
):
  | { target: Share; reason?: undefined }
  | { target?: undefined; reason: string } {
  const matches = known.filter(
    (s) => s.share === share && (host === undefined || s.host === host),
  );
  if (matches.length === 0) return { reason: "unknown_share" };
  if (matches.length > 1) return { reason: "ambiguous_share" };
  return { target: matches[0] as Share };
}

/** The `host` key of an output entry: present only when `list_shares` reported one. */
function hostOf(target: Share): { host?: string } {
  return target.host ? { host: target.host } : {};
}

/** `file_info`, then `read_file` from line 1 with an `end_line` estimated from the byte limit, cut to the byte limit. */
async function fetchExcerpt(
  up: Constellation,
  config: Pick<Config, "filesMaxDocumentBytes">,
  target: Share,
  path: string,
  timeoutMs: number,
): Promise<Excerpt> {
  const location = {
    share: target.share,
    ...(target.host ? { host: target.host } : {}),
    relative_path: path,
  };
  try {
    const info = await up.call("file_info", location, timeoutMs);
    if (info.type !== "file") return { kind: "skip", reason: "not_a_file" };
    const endLine = Math.max(50, Math.floor(config.filesMaxDocumentBytes / 40));
    const read = await up.call(
      "read_file",
      {
        ...location,
        start_line: 1,
        end_line: endLine,
        // Constellation may not apply `max_bytes` yet; unknown arguments are ignored, and the cut below holds.
        max_bytes: config.filesMaxDocumentBytes,
      },
      timeoutMs,
    );
    if (typeof read.content !== "string")
      return { kind: "skip", reason: "not_text" };
    const { text, cut } = cutUtf8(read.content, config.filesMaxDocumentBytes);
    // NUL bytes or a replacement character mean binary data read as text.
    if (text.includes("\0") || text.includes("�"))
      return { kind: "skip", reason: "not_text" };
    if (text.trim() === "") return { kind: "skip", reason: "empty" };
    const moreLines =
      typeof read.total_lines === "number" && read.total_lines > endLine;
    return { kind: "text", text, truncated: cut || moreLines };
  } catch (e) {
    if (e instanceof UpstreamUnauthorized) throw e;
    // The upstream tool refusing a file that file_info described means it isn't something to read as text.
    if (e instanceof UpstreamToolError)
      return { kind: "skip", reason: "not_text" };
    return { kind: "skip", reason: "unavailable" };
  }
}

/** The first `maxBytes` bytes of `text`, cut so that no character is split. */
export function cutUtf8(
  text: string,
  maxBytes: number,
): { text: string; cut: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, cut: false };
  let end = maxBytes;
  // `end` is the first byte left out. A continuation byte (10xxxxxx) there means the cut is inside a character.
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
}

/**
 * One request to the summarizer, as the asking person (their internal token). Any failure is a `FilesError` with
 * a short message and the status logged, never the file text.
 */
async function summarize(
  ctx: FilesContext,
  documents: Array<{
    id: string;
    label: string;
    text: string;
    truncated: boolean;
  }>,
  question: string | undefined,
): Promise<Map<string, string>> {
  const summarizer = ctx.config.summarizer;
  if (!summarizer) throw new FilesError(SUMMARY_UNAVAILABLE_MESSAGE);
  const started = performance.now();
  const fail = (status: number | string, message: string): never => {
    log("files_summarizer_failed", {
      status,
      documents: documents.length,
      ms: Math.round(performance.now() - started),
    });
    throw new FilesError(message);
  };
  let response: Response;
  try {
    response = await (ctx.fetchFn ?? globalThis.fetch)(
      `${summarizer.url}/summarize`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [SERVICE_TOKEN_HEADER]: summarizer.token,
          authorization: ctx.authorization,
        },
        body: JSON.stringify({
          ...(question ? { question } : {}),
          documents,
        }),
        signal: AbortSignal.timeout(SUMMARIZER_TIMEOUT_MS),
      },
    );
  } catch (e) {
    return fail(
      e instanceof Error && e.name === "TimeoutError"
        ? "timeout"
        : "unreachable",
      SUMMARY_UNAVAILABLE_MESSAGE,
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    return fail(
      response.status,
      response.status === 403
        ? NO_MODEL_ACCESS_MESSAGE
        : SUMMARY_UNAVAILABLE_MESSAGE,
    );
  }
  const body: unknown = await response.json().catch(() => undefined);
  const list =
    isRecord(body) && Array.isArray(body.summaries) ? body.summaries : [];
  const summaries = new Map<string, string>();
  for (const entry of list as unknown[]) {
    if (
      isRecord(entry) &&
      typeof entry.id === "string" &&
      typeof entry.summary === "string"
    )
      summaries.set(entry.id, entry.summary.slice(0, MAX_SUMMARY_CHARS));
  }
  return summaries;
}

async function listShares(
  up: Constellation,
  timeoutMs: number,
): Promise<Share[]> {
  const reply = await up.call("list_shares", {}, timeoutMs);
  const entries: unknown[] = Array.isArray(reply.shares) ? reply.shares : [];
  return entries.filter(isRecord).flatMap((entry) =>
    typeof entry.share === "string" && entry.share !== ""
      ? [
          {
            share: entry.share,
            host: typeof entry.host === "string" ? entry.host : undefined,
          },
        ]
      : [],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isShortString(value: unknown): value is string {
  return (
    typeof value === "string" && value !== "" && value.length <= MAX_PATH_CHARS
  );
}
