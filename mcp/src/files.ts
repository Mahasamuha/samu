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
 * File text reaches only the summarizer; the assistant's model gets share-and-path links, and summaries when the
 * summarizer is on. Logs carry connector, operation, status, `ms` and counts; never patterns, paths, file text or
 * summaries.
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
/** Total budget of one tool call: the phone gives up at 30 s (docs/phase4-api.md §5). */
const TOTAL_BUDGET_MS = 25_000;
/** Under this much time left, the summarizer isn't called. */
const MIN_SUMMARIZER_MS = 2_000;
/** The phone caps a tool reply at 64 KiB; replies are held to this many bytes of JSON. */
export const REPLY_BUDGET_BYTES = 48 * 1024;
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
  /** Resolves the caller's Constellation connection again, after accounts says a 401 didn't kill it. */
  resolveCredential: () => Promise<OAuthCredential | undefined>;
  fetchFn?: typeof fetch;
  /** Per upstream call, and for connecting; tests shorten it. */
  upstreamTimeoutMs?: number;
  /** Replaces the 25 s total budget (tests). */
  totalBudgetMs?: number;
}

/** `host` is present only when Constellation's `list_shares` reported one for the share. */
export interface SearchResult {
  share: string;
  host?: string;
  path: string;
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

/** What is left of one tool call's budget, and the timeout for the next upstream call. */
interface Limits {
  remaining(): number;
  timeout(): number;
}

/** Every upstream response passes through a ceiling of this many bytes (docs/phase4-api.md §5). */
export function responseCeiling(documentBytes: number): number {
  return Math.max(4 * documentBytes + 64 * 1024, 256 * 1024);
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/**
 * Opens one Constellation session for the operation, closes it after, and maps upstream failures to `FilesError`.
 * After a 401 it asks accounts whether the connection is really dead: if so, the reconnect message; if not, the
 * credential is resolved again and the whole operation runs once more, with no second retry.
 */
async function withConstellation<T>(
  ctx: FilesContext,
  operation: string,
  run: (upstream: Constellation, limits: Limits) => Promise<T>,
): Promise<T> {
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const budget = ctx.totalBudgetMs ?? TOTAL_BUDGET_MS;
  const perCall = ctx.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const limits: Limits = {
    remaining: () => budget - (performance.now() - started),
    timeout: () =>
      Math.max(1, Math.floor(Math.min(perCall, limits.remaining()))),
  };
  const attempt = async (credential: OAuthCredential): Promise<T> => {
    let upstream: Constellation | undefined;
    try {
      upstream = await Constellation.open(
        {
          credential,
          maxResponseBytes: responseCeiling(ctx.config.filesMaxDocumentBytes),
          fetchFn: ctx.fetchFn,
        },
        limits.timeout(),
      );
      return await run(upstream, limits);
    } finally {
      await upstream?.close();
    }
  };

  try {
    try {
      return await attempt(ctx.credential);
    } catch (e) {
      if (!(e instanceof UpstreamUnauthorized)) throw e;
      log(operation, {
        connector: CONNECTOR,
        status: "unauthorized",
        ms: ms(),
      });
      return await retryAfterUnauthorized(ctx, attempt);
    }
  } catch (e) {
    if (e instanceof FilesError) throw e;
    log(operation, {
      connector: CONNECTOR,
      status: e instanceof UpstreamFailure && e.timedOut ? "timeout" : "failed",
      ms: ms(),
    });
    throw new FilesError(UNAVAILABLE_MESSAGE);
  }
}

async function retryAfterUnauthorized<T>(
  ctx: FilesContext,
  attempt: (credential: OAuthCredential) => Promise<T>,
): Promise<T> {
  let status: "active" | "needs_reconnect";
  let fresh: OAuthCredential | undefined;
  try {
    status = await ctx.credentials.markNeedsReconnect(
      ctx.authorization,
      CONNECTOR,
    );
    if (status === "needs_reconnect") throw new FilesError(RECONNECT_MESSAGE);
    fresh = await ctx.resolveCredential();
  } catch (e) {
    if (e instanceof FilesError) throw e;
    throw new FilesError(UNAVAILABLE_MESSAGE);
  }
  if (!fresh) throw new FilesError(UNAVAILABLE_MESSAGE);
  try {
    return await attempt(fresh);
  } catch (e) {
    if (e instanceof UpstreamUnauthorized)
      throw new FilesError(RECONNECT_MESSAGE);
    throw e;
  }
}

/**
 * Searches the person's shares, in parallel, for a file name glob or a literal string in contents. Results are
 * joined in share order and cut to the first `filesMaxResults`; Constellation gives no ranking. Only share and
 * path come back: no matching lines (docs/phase4-api.md §5).
 */
export async function filesSearch(
  ctx: FilesContext,
  args: { pattern: string; by: "name" | "content"; shares?: string[] },
): Promise<SearchOutcome> {
  const started = performance.now();
  const outcome = await withConstellation(
    ctx,
    "files_search",
    async (up, limits) => {
      const known = await listShares(up, limits);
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
          searchShare(up, ctx.config, target, args, limits),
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
        // One share's 401 means the connection is in doubt: no partial results.
        if (result.reason instanceof UpstreamUnauthorized) throw result.reason;
        const timedOut =
          result.reason instanceof UpstreamFailure && result.reason.timedOut;
        skippedShares.push({
          share,
          reason: timedOut ? "timeout" : "unavailable",
        });
      });

      const results = found.slice(0, ctx.config.filesMaxResults);
      const reply: SearchOutcome = {
        results,
        truncated: upstreamTruncated || found.length > results.length,
        seen: found.length,
        skippedShares,
      };
      // The phone caps a reply at 64 KiB: drop trailing results until it fits.
      while (
        reply.results.length > 0 &&
        jsonBytes(reply) > REPLY_BUDGET_BYTES
      ) {
        reply.results.pop();
        reply.truncated = true;
      }
      return reply;
    },
  );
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
  limits: Limits,
): Promise<{ results: SearchResult[]; truncated: boolean }> {
  const reply = await up.call(
    args.by === "name" ? "find_files" : "grep_files",
    {
      share: target.share,
      ...(target.host ? { host: target.host } : {}),
      pattern: args.pattern,
      type: args.by === "name" ? "glob" : "literal",
      // Constellation may not apply `limit` yet; unknown arguments are ignored, and the cut below holds either way.
      limit: config.filesMaxResults,
    },
    limits.timeout(),
  );
  // Name search returns paths; content search returns files with their matching lines, which are dropped here.
  const paths: unknown[] =
    args.by === "name"
      ? asArray(reply.matches)
      : asArray(reply.results)
          .filter(isRecord)
          .map((entry) => entry.file);
  const all = paths
    .filter(isShortString)
    .map((path) => ({ share: target.share, ...hostOf(target), path }));
  return {
    results: all.slice(0, config.filesMaxResults),
    truncated: reply.truncated === true || all.length > config.filesMaxResults,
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
    async (up, limits) => {
      const known = await listShares(up, limits);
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
            ? fetchExcerpt(up, ctx.config, resolved.target, link.path, limits)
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
          : await summarize(ctx, documents, args.question, limits);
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
      const reply: SummarizeOutcome = { documents: summarized, skipped };
      // The phone caps a reply at 64 KiB: move trailing documents into `skipped` until it fits.
      // Dropped ones go in front of the later skips, so they stay in the order the person asked.
      const dropAt = reply.skipped.length;
      while (jsonBytes(reply) > REPLY_BUDGET_BYTES) {
        const dropped = reply.documents.pop();
        if (dropped) {
          const { summary: _summary, truncated: _truncated, ...link } = dropped;
          reply.skipped.splice(dropAt, 0, { ...link, reason: "over_limit" });
        } else if (!reply.skipped.pop()) break;
      }
      return reply;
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
  limits: Limits,
): Promise<Excerpt> {
  const location = {
    share: target.share,
    ...(target.host ? { host: target.host } : {}),
    relative_path: path,
  };
  try {
    const info = await up.call("file_info", location, limits.timeout());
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
      limits.timeout(),
    );
    if (typeof read.content !== "string")
      return { kind: "skip", reason: "unreadable" };
    const { text, cut } = cutUtf8(read.content, config.filesMaxDocumentBytes);
    // NUL bytes or a replacement character mean binary data read as text.
    if (text.includes("\0") || text.includes("�"))
      return { kind: "skip", reason: "not_text" };
    if (text.trim() === "") return { kind: "skip", reason: "empty" };
    const moreLines =
      typeof read.total_lines === "number" && read.total_lines > endLine;
    // Constellation cutting at `max_bytes` leaves exactly that many bytes, so reaching the limit means cut.
    const atLimit =
      Buffer.byteLength(read.content) >= config.filesMaxDocumentBytes;
    return {
      kind: "text",
      text,
      truncated: cut || moreLines || read.truncated === true || atLimit,
    };
  } catch (e) {
    if (e instanceof UpstreamUnauthorized) throw e;
    if (e instanceof UpstreamToolError)
      return { kind: "skip", reason: "unreadable" };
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
 * One request to the summarizer, as the asking person (their internal token), with whatever is left of the tool's
 * budget. Any failure is a `FilesError` with a short message and the status logged, never the file text.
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
  limits: Limits,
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
  const left = limits.remaining();
  if (left < MIN_SUMMARIZER_MS)
    return fail("deadline", SUMMARY_UNAVAILABLE_MESSAGE);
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
        signal: AbortSignal.timeout(Math.floor(left)),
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
    if (response.status === 413) {
      // The summarizer's limits are below this service's: a configuration error, never the person's doing.
      log("summarizer_limits_mismatch", {
        documents: documents.length,
        bytes: documents.reduce((n, d) => n + Buffer.byteLength(d.text), 0),
      });
    }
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

async function listShares(up: Constellation, limits: Limits): Promise<Share[]> {
  const reply = await up.call("list_shares", {}, limits.timeout());
  return asArray(reply.shares)
    .filter(isRecord)
    .flatMap((entry) =>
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

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isShortString(value: unknown): value is string {
  return (
    typeof value === "string" && value !== "" && value.length <= MAX_PATH_CHARS
  );
}
