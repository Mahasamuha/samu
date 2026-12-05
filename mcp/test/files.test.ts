import assert from "node:assert/strict";
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  test,
} from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SERVICE_TOKEN_HEADER } from "@samu/server-kit";
import { captureLogs } from "@samu/server-kit/testing";
import type { CapabilityCatalog } from "../src/capabilities.js";
import type { Config } from "../src/config.js";
import { ceilingFetch } from "../src/constellation.js";
import type { OAuthCredential } from "../src/credentials.js";
import { cutUtf8, RECONNECT_MESSAGE, responseCeiling } from "../src/files.js";
import {
  connectorsFor,
  createHandlers,
  type Principal,
} from "../src/server.js";
import { delay, FakeConstellation } from "./fakeConstellation.js";
import { fakeCredentials, testConfig } from "./helpers.js";

const INTERNAL = "Bearer internal-token-of-the-asking-person";
const SUMMARIZER_URL = "http://summarizer.invalid:8080";
const SUMMARIZER_TOKEN = "t".repeat(32);
const ACCESS_TOKEN = "access-token-do-not-leak";
const FILE_TEXT = "FILE-TEXT-do-not-leak";
const PATTERN = "PATTERN-do-not-leak";
const SUMMARY = "SUMMARY-do-not-leak";
const ALLOWED = [
  "list_shares",
  "find_files",
  "grep_files",
  "file_info",
  "read_file",
];

const catalog: CapabilityCatalog = {
  capabilities: [
    {
      id: "files",
      title: "Files",
      description: "Files",
      load: "lazy",
      tools: [
        { name: "files_search", where: "remote" },
        { name: "files_summarize", where: "remote", required: false },
      ],
    },
  ],
  skills: [],
};

const principal: Principal = { subject: "user-1", authorization: INTERNAL };

/** The summarizer, as a fetch the MCP service is handed. */
interface SummarizerCall {
  url: string;
  headers: Record<string, string>;
  body: {
    question?: string;
    documents: Array<{
      id: string;
      label: string;
      text: string;
      truncated: boolean;
    }>;
  };
}

let fake: FakeConstellation;
let summarizerCalls: SummarizerCall[];
let summarizerReply: (call: SummarizerCall) => Response | Error;
let logs: string[];

before(async () => {
  fake = await FakeConstellation.start();
});
after(async () => {
  await fake.stop();
});
beforeEach(() => {
  fake.reset();
  summarizerCalls = [];
  summarizerReply = ({ body }) =>
    Response.json({
      summaries: body.documents.map((d) => ({
        id: d.id,
        summary: `${SUMMARY} ${d.id}`,
      })),
    });
  logs = captureLogs();
  fake.on("list_shares", () => ({
    shares: [
      { share: "notes", host: "host-a" },
      { share: "docs", host: "host-b" },
      { share: "media", host: "host-c" },
    ],
  }));
});
afterEach(() => {
  assert.equal(
    fake.calls.filter((c) => c.tool === "write_file").length,
    0,
    "a tool outside the allowlist was called",
  );
  assert.equal(
    fake.calls.filter((c) => c.tool === "list_directory").length,
    0,
    "a tool outside the allowlist was called",
  );
});

const routedFetch: typeof fetch = (input, init) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (!url.startsWith(SUMMARIZER_URL)) return fetch(input, init);
  const call: SummarizerCall = {
    url,
    headers: init?.headers as Record<string, string>,
    body: JSON.parse(init?.body as string) as SummarizerCall["body"],
  };
  summarizerCalls.push(call);
  const reply = summarizerReply(call);
  return reply instanceof Error
    ? Promise.reject(reply)
    : Promise.resolve(reply);
};

interface Options {
  config?: Partial<Config>;
  /** Without a summarizer by default; the tests that need one ask for it. */
  summarizer?: boolean;
  tools?: string[];
  /** Left out when false: the caller has no Constellation connection. */
  connected?: boolean;
  timeoutMs?: number;
}

async function connect(options: Options = {}) {
  const credential: OAuthCredential = {
    accessToken: ACCESS_TOKEN,
    upstreamUrl: fake.url,
    tools: options.tools ?? ALLOWED,
  };
  const credentials = fakeCredentials(
    options.connected === false ? {} : { constellation: credential },
  );
  const config = testConfig({
    ...(options.summarizer
      ? { summarizer: { url: SUMMARIZER_URL, token: SUMMARIZER_TOKEN } }
      : {}),
    ...options.config,
  });
  const server = await createHandlers(config, catalog, {
    verifier: { verify: () => Promise.resolve({ subject: "user-1" }) },
    credentials,
    fetchFn: routedFetch,
    upstreamTimeoutMs: options.timeoutMs,
  }).buildServer(principal);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test-client", version: "0" });
  await client.connect(clientSide);
  return { client, credentials };
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;
const textOf = (r: ToolResult) =>
  (r.content as Array<{ text: string }>)[0]?.text ?? "";
interface SearchBody {
  results: Array<{
    share: string;
    host?: string;
    path: string;
    lines?: Array<{ line: number; text: string }>;
  }>;
  truncated: boolean;
  seen: number;
  skippedShares: Array<{ share: string; reason: string }>;
}
interface SummarizeBody {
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
const searchBody = (r: ToolResult) => JSON.parse(textOf(r)) as SearchBody;
const summarizeBody = (r: ToolResult) => JSON.parse(textOf(r)) as SummarizeBody;

async function search(
  args: { pattern: string; by: "name" | "content"; shares?: string[] },
  options: Options = {},
) {
  const { client, credentials } = await connect(options);
  return {
    result: await client.callTool({ name: "files_search", arguments: args }),
    credentials,
  };
}

async function summarize(
  args: {
    files: Array<{ share: string; host?: string; path: string }>;
    question?: string;
  },
  options: Options = {},
) {
  const { client, credentials } = await connect({
    summarizer: true,
    ...options,
  });
  return {
    result: await client.callTool({ name: "files_summarize", arguments: args }),
    credentials,
  };
}

/** A fake where every share has `info` and `content` for any path. */
function serveFile(info: object, content: object | { error: string }) {
  fake.on("file_info", () => info as Record<string, unknown>);
  fake.on("read_file", () => content as Record<string, unknown>);
}

describe("tool registration", () => {
  const names = async (options: Options) =>
    (await (await connect(options)).client.listTools()).tools
      .map((t) => t.name)
      .sort();

  test("with a summarizer both tools are offered", async () => {
    assert.deepEqual(await names({ summarizer: true }), [
      "files_search",
      "files_summarize",
    ]);
  });

  test("without a summarizer only files_search is offered", async () => {
    assert.deepEqual(await names({}), ["files_search"]);
  });

  test("with no Constellation connection neither is offered", async () => {
    assert.deepEqual(await names({ connected: false, summarizer: true }), []);
  });

  test("both are read-only and open-world (outside content to the phone)", async () => {
    const { client } = await connect({ summarizer: true });
    for (const tool of (await client.listTools()).tools)
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        openWorldHint: true,
      });
  });

  test("files_search never promises summaries", async () => {
    const { client } = await connect({});
    const tool = (await client.listTools()).tools.find(
      (t) => t.name === "files_search",
    );
    assert.doesNotMatch(tool?.description ?? "", /summar/i);
  });

  test("the capability and files_search are in the index with or without the summarizer", async () => {
    for (const summarizer of [true, false]) {
      const { client } = await connect({ summarizer });
      const read = await client.readResource({ uri: "capability://index" });
      const index = JSON.parse((read.contents[0] as { text: string }).text) as {
        capabilities: Array<{ id: string }>;
        tools: Array<{ name: string }>;
      };
      assert.deepEqual(
        index.capabilities.map((c) => c.id),
        ["files"],
      );
      assert.deepEqual(
        index.tools.map((t) => t.name),
        summarizer ? ["files_search", "files_summarize"] : ["files_search"],
      );
    }
  });

  test("the capability is absent from the index without a connection", async () => {
    const { client } = await connect({ connected: false });
    const read = await client.readResource({ uri: "capability://index" });
    const index = JSON.parse((read.contents[0] as { text: string }).text) as {
      capabilities: unknown[];
    };
    assert.deepEqual(index.capabilities, []);
  });

  test("a tools/call for either tool resolves only constellation", () => {
    for (const name of ["files_search", "files_summarize"])
      assert.deepEqual(
        connectorsFor({ method: "tools/call", params: { name } }),
        ["constellation"],
      );
  });
});

describe("files_search", () => {
  test("shares are joined in list order, whichever answers first, and cut to the first N", async () => {
    fake.on("find_files", async (args) => {
      if (args.share === "notes") await delay(100);
      return {
        matches:
          args.share === "notes"
            ? ["a1.md", "a2.md"]
            : args.share === "docs"
              ? ["b1.md", "b2.md", "b3.md"]
              : ["c1.md"],
        truncated: false,
      };
    });
    const { result } = await search(
      { pattern: "*.md", by: "name" },
      { config: { filesMaxResults: 4 } },
    );
    const body = searchBody(result);
    assert.deepEqual(body.results, [
      { share: "notes", host: "host-a", path: "a1.md" },
      { share: "notes", host: "host-a", path: "a2.md" },
      { share: "docs", host: "host-b", path: "b1.md" },
      { share: "docs", host: "host-b", path: "b2.md" },
    ]);
    assert.equal(body.truncated, true);
    assert.equal(body.seen, 6);
    assert.deepEqual(body.skippedShares, []);
  });

  test("the host goes with each share, and limit is always sent upstream", async () => {
    fake.on("find_files", () => ({ matches: [], truncated: false }));
    await search(
      { pattern: "*.md", by: "name" },
      { config: { filesMaxResults: 7 } },
    );
    const wire = fake.wire.filter((c) => c.tool === "find_files");
    assert.equal(wire.length, 3);
    for (const { args } of wire) {
      assert.equal(args.limit, 7);
      assert.equal(args.pattern, "*.md");
    }
    assert.deepEqual(wire.map((c) => [c.args.share, c.args.host]).sort(), [
      ["docs", "host-b"],
      ["media", "host-c"],
      ["notes", "host-a"],
    ]);
  });

  test("the pinned SDK ignores the arguments Constellation doesn't know yet (limit, max_bytes)", async () => {
    fake.on("find_files", () => ({ matches: ["x.md"], truncated: false }));
    const { result } = await search({ pattern: "x", by: "name" });
    assert.notEqual(result.isError, true);
    const call = fake.calls.find((c) => c.tool === "find_files");
    assert.ok(call, "the handler ran");
    assert.equal("limit" in call.args, false, "stripped by the schema parse");
    assert.equal(
      fake.wire.find((c) => c.tool === "find_files")?.args.limit,
      20,
      "but sent",
    );
  });

  test("named shares are searched in the order named; an unknown one is reported", async () => {
    fake.on("find_files", (args) => ({
      matches: [`${String(args.share)}.md`],
      truncated: false,
    }));
    const { result } = await search({
      pattern: "*.md",
      by: "name",
      shares: ["media", "nope", "notes"],
    });
    const body = searchBody(result);
    assert.deepEqual(
      body.results.map((r: { share: string }) => r.share),
      ["media", "notes"],
    );
    assert.deepEqual(body.skippedShares, [
      { share: "nope", reason: "unknown" },
    ]);
    assert.ok(!fake.calls.some((c) => c.args.share === "docs"));
  });

  test("a slow share is skipped as a timeout and an erroring one as unavailable; the rest still answer", async () => {
    fake.on("find_files", async (args) => {
      if (args.share === "docs") {
        await delay(1_000);
        return { matches: ["late.md"], truncated: false };
      }
      if (args.share === "media") return { error: "share offline /private" };
      return { matches: ["a.md"], truncated: false };
    });
    const { result } = await search(
      { pattern: "*.md", by: "name" },
      { timeoutMs: 250 },
    );
    const body = searchBody(result);
    assert.deepEqual(body.results, [
      { share: "notes", host: "host-a", path: "a.md" },
    ]);
    assert.deepEqual(body.skippedShares, [
      { share: "docs", reason: "timeout" },
      { share: "media", reason: "unavailable" },
    ]);
    assert.ok(!textOf(result).includes("private"));
  });

  test("a content search is a literal grep: three lines a file at most, each cut to 200 characters", async () => {
    fake.on("grep_files", () => ({
      results: [
        {
          file: "boiler.md",
          matches: Array.from({ length: 5 }, (_, i) => ({
            line: i + 1,
            text: "x".repeat(500),
          })),
        },
        { file: "other.md", matches: [{ line: 9, text: "short" }] },
      ],
      truncated: false,
    }));
    const { result } = await search({
      pattern: "boiler",
      by: "content",
      shares: ["notes"],
    });
    const body = searchBody(result);
    assert.equal(body.results.length, 2);
    assert.equal(body.results[0]?.lines?.length, 3);
    assert.equal(body.results[0]?.lines?.[0]?.text.length, 200);
    assert.deepEqual(body.results[1], {
      share: "notes",
      host: "host-a",
      path: "other.md",
      lines: [{ line: 9, text: "short" }],
    });
    const wire = fake.wire.find((c) => c.tool === "grep_files");
    assert.equal(wire?.args.type, "literal");
    assert.equal(fake.calls.filter((c) => c.tool === "find_files").length, 0);
  });

  test("an upstream's truncated flag is passed on, and nonsense entries are dropped", async () => {
    fake.on("find_files", () => ({
      matches: ["ok.md", 42, "", null, "x".repeat(5_000)],
      truncated: true,
    }));
    const { result } = await search({
      pattern: "*",
      by: "name",
      shares: ["notes"],
    });
    const body = searchBody(result);
    assert.deepEqual(body.results, [
      { share: "notes", host: "host-a", path: "ok.md" },
    ]);
    assert.equal(body.truncated, true);
  });

  test("an upstream response over the ceiling aborts and the share is skipped", async () => {
    fake.on("find_files", (args) =>
      args.share === "notes"
        ? { matches: ["x".repeat(900)], filler: "y".repeat(400_000) }
        : { matches: ["fine.md"], truncated: false },
    );
    // The SDK doesn't fail the call when its response stream errors, so it ends at the per-call timeout.
    const { result } = await search(
      { pattern: "*", by: "name" },
      { timeoutMs: 300 },
    );
    const body = searchBody(result);
    assert.deepEqual(body.skippedShares, [
      { share: "notes", reason: "timeout" },
    ]);
    assert.deepEqual(
      body.results.map((r: { path: string }) => r.path),
      ["fine.md", "fine.md"],
    );
  });

  test("a tool outside the credential's allowlist is never called", async () => {
    fake.on("find_files", () => ({ matches: ["a.md"], truncated: false }));
    const { result } = await search(
      { pattern: "*", by: "name" },
      { tools: ["list_shares"] },
    );
    assert.equal(fake.calls.filter((c) => c.tool === "find_files").length, 0);
    assert.deepEqual(searchBody(result).results, []);
    assert.equal(searchBody(result).skippedShares.length, 3);
  });
});

describe("files_summarize", () => {
  const file = (path: string, share = "notes") => ({ share, path });

  test("sends the first bytes of each file to the summarizer as the asking person, and returns summaries with their links", async () => {
    serveFile(
      { size: 100, mtime: "2026-12-01T00:00:00Z", type: "file" },
      { content: "line one\nline two\n", total_lines: 2 },
    );
    const { result } = await summarize({
      files: [file("a.md"), file("sub/b.md", "docs")],
      question: "  where is the model number?  ",
    });
    assert.equal(summarizerCalls.length, 1);
    const call = summarizerCalls[0] as SummarizerCall;
    assert.equal(call.url, `${SUMMARIZER_URL}/summarize`);
    assert.equal(call.headers[SERVICE_TOKEN_HEADER], SUMMARIZER_TOKEN);
    assert.equal(call.headers.authorization, INTERNAL);
    assert.deepEqual(call.body, {
      question: "where is the model number?",
      documents: [
        {
          id: "0",
          label: "notes/a.md",
          text: "line one\nline two\n",
          truncated: false,
        },
        {
          id: "1",
          label: "docs/sub/b.md",
          text: "line one\nline two\n",
          truncated: false,
        },
      ],
    });
    assert.deepEqual(summarizeBody(result), {
      documents: [
        {
          share: "notes",
          host: "host-a",
          path: "a.md",
          summary: `${SUMMARY} 0`,
          truncated: false,
        },
        {
          share: "docs",
          host: "host-b",
          path: "sub/b.md",
          summary: `${SUMMARY} 1`,
          truncated: false,
        },
      ],
      skipped: [],
    });
  });

  test("no question key goes to the summarizer when none was asked", async () => {
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    await summarize({ files: [file("a.md")], question: "   " });
    assert.equal("question" in (summarizerCalls[0]?.body ?? {}), false);
  });

  test("ids are indexes, never paths, and a long label is cut to 512 characters", async () => {
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    await summarize({ files: [file("p".repeat(900))] });
    const doc = summarizerCalls[0]?.body.documents[0];
    assert.equal(doc?.id, "0");
    assert.equal(doc?.label.length, 512);
  });

  test("summaries are matched back by id, whatever order they come in, and a missing one is skipped", async () => {
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    summarizerReply = () =>
      Response.json({
        summaries: [
          { id: "2", summary: "third" },
          { id: "0", summary: "first" },
        ],
      });
    const { result } = await summarize({
      files: [file("a.md"), file("b.md"), file("c.md")],
    });
    const body = summarizeBody(result);
    assert.deepEqual(
      body.documents.map((d: { path: string; summary: string }) => [
        d.path,
        d.summary,
      ]),
      [
        ["a.md", "first"],
        ["c.md", "third"],
      ],
    );
    assert.deepEqual(body.skipped, [
      { share: "notes", host: "host-a", path: "b.md", reason: "no_summary" },
    ]);
  });

  test("only the first FILES_MAX_DOCUMENTS files are taken; the rest are reported", async () => {
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    const { result } = await summarize(
      { files: [file("a"), file("b"), file("c")] },
      { config: { filesMaxDocuments: 2 } },
    );
    assert.equal(summarizerCalls[0]?.body.documents.length, 2);
    assert.deepEqual(summarizeBody(result).skipped, [
      { share: "notes", path: "c", reason: "over_limit" },
    ]);
    assert.equal(fake.calls.filter((c) => c.tool === "read_file").length, 2);
  });

  test("read_file is asked for line 1 up to max(50, bytes / 40) lines, with max_bytes", async () => {
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    await summarize({ files: [file("a.md")] });
    await summarize(
      { files: [file("a.md")] },
      { config: { filesMaxDocumentBytes: 100 } },
    );
    const reads = fake.wire.filter((c) => c.tool === "read_file");
    assert.deepEqual(
      reads.map((r) => [r.args.start_line, r.args.end_line, r.args.max_bytes]),
      [
        [1, 409, 16_384],
        [1, 50, 100],
      ],
    );
    assert.equal(reads[0]?.args.host, "host-a");
  });

  test("the excerpt is cut on a character boundary, and marked truncated", async () => {
    serveFile(
      { type: "file", size: 9 },
      { content: "abcdéfg", total_lines: 1 },
    );
    const { result } = await summarize(
      { files: [file("a.md")] },
      { config: { filesMaxDocumentBytes: 5 } },
    );
    // "abcd" is 4 bytes and the "é" would span bytes 4 and 5: the cut stops before it.
    assert.deepEqual(summarizerCalls[0]?.body.documents[0], {
      id: "0",
      label: "notes/a.md",
      text: "abcd",
      truncated: true,
    });
    assert.equal(summarizeBody(result).documents[0]?.truncated, true);
  });

  test("more lines than were asked for also means truncated", async () => {
    serveFile(
      { type: "file", size: 9 },
      { content: "short", total_lines: 5_000 },
    );
    await summarize({ files: [file("a.md")] });
    assert.equal(summarizerCalls[0]?.body.documents[0]?.truncated, true);
  });

  test("directories, files that aren't text and empty files are skipped with a reason and never sent", async () => {
    fake.on("file_info", (args) => ({
      type: args.relative_path === "dir" ? "directory" : "file",
      size: 1,
    }));
    fake.on("read_file", (args) => {
      switch (args.relative_path) {
        case "binary.bin":
          return { error: "File is not valid text" };
        case "nul.dat":
          return { content: "ab\u0000cd", total_lines: 1 };
        case "latin.txt":
          return { content: "caf�", total_lines: 1 };
        case "blank.md":
          return { content: "  \n\t\n", total_lines: 2 };
        case "weird.md":
          return { content: 42 as unknown as string };
        default:
          return { content: `${FILE_TEXT} ok`, total_lines: 1 };
      }
    });
    const { result } = await summarize(
      {
        files: [
          file("dir"),
          file("binary.bin"),
          file("nul.dat"),
          file("latin.txt"),
          file("blank.md"),
          file("weird.md"),
          file("good.md"),
        ],
      },
      { config: { filesMaxDocuments: 10 } },
    );
    assert.deepEqual(
      summarizerCalls[0]?.body.documents.map((d) => d.label),
      ["notes/good.md"],
    );
    assert.deepEqual(summarizeBody(result).skipped, [
      { share: "notes", host: "host-a", path: "dir", reason: "not_a_file" },
      {
        share: "notes",
        host: "host-a",
        path: "binary.bin",
        reason: "not_text",
      },
      { share: "notes", host: "host-a", path: "nul.dat", reason: "not_text" },
      { share: "notes", host: "host-a", path: "latin.txt", reason: "not_text" },
      { share: "notes", host: "host-a", path: "blank.md", reason: "empty" },
      { share: "notes", host: "host-a", path: "weird.md", reason: "not_text" },
    ]);
  });

  test("when every file is skipped the summarizer isn't called at all", async () => {
    serveFile({ type: "directory", size: 0 }, {});
    const { result } = await summarize({ files: [file("dir")] });
    assert.equal(summarizerCalls.length, 0);
    assert.notEqual(result.isError, true);
    assert.deepEqual(summarizeBody(result), {
      documents: [],
      skipped: [
        { share: "notes", host: "host-a", path: "dir", reason: "not_a_file" },
      ],
    });
  });

  test("a share the person doesn't have is skipped, not guessed at", async () => {
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    const { result } = await summarize({ files: [file("a.md", "elsewhere")] });
    assert.deepEqual(summarizeBody(result).skipped, [
      { share: "elsewhere", path: "a.md", reason: "unknown_share" },
    ]);
    assert.equal(fake.calls.filter((c) => c.tool === "file_info").length, 0);
  });

  test("a tool outside the credential's allowlist is never called", async () => {
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    const { result } = await summarize(
      { files: [file("a.md")] },
      { tools: ["list_shares", "read_file"] },
    );
    assert.equal(fake.calls.filter((c) => c.tool === "file_info").length, 0);
    assert.deepEqual(summarizeBody(result).skipped, [
      { share: "notes", host: "host-a", path: "a.md", reason: "unavailable" },
    ]);
  });

  test("a response over the ceiling aborts and the file is skipped", async () => {
    serveFile(
      { type: "file", size: 1 },
      { content: "x".repeat(400_000), total_lines: 1 },
    );
    const { result } = await summarize(
      { files: [file("big.md")] },
      { config: { filesMaxDocumentBytes: 100 }, timeoutMs: 300 },
    );
    assert.equal(summarizerCalls.length, 0);
    assert.deepEqual(summarizeBody(result).skipped, [
      { share: "notes", host: "host-a", path: "big.md", reason: "unavailable" },
    ]);
  });

  describe("summarizer failures", () => {
    beforeEach(() => {
      serveFile(
        { type: "file", size: 1 },
        { content: FILE_TEXT, total_lines: 1 },
      );
    });

    for (const [status, message] of [
      [401, "Summaries are unavailable right now."],
      [403, "Your account has no model access for summaries."],
      [413, "Summaries are unavailable right now."],
      [502, "Summaries are unavailable right now."],
      [503, "Summaries are unavailable right now."],
    ] as const) {
      test(`${status} is an isError with a short message, the status logged, and no file text`, async () => {
        summarizerReply = () =>
          Response.json({ error: `echo ${FILE_TEXT}` }, { status });
        const { result } = await summarize({ files: [file("a.md")] });
        assert.equal(result.isError, true);
        assert.equal(textOf(result), message);
        assert.ok(
          logs.some(
            (l) =>
              l.includes("files_summarizer_failed") &&
              l.includes(`"status":${status}`),
          ),
        );
        assert.ok(!logs.join("").includes(FILE_TEXT));
      });
    }

    test("an unreachable or timed-out summarizer is the same short message", async () => {
      for (const error of [
        new Error(`connect ECONNREFUSED ${FILE_TEXT}`),
        Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      ]) {
        summarizerReply = () => error;
        const { result } = await summarize({ files: [file("a.md")] });
        assert.equal(result.isError, true);
        assert.equal(textOf(result), "Summaries are unavailable right now.");
      }
      assert.ok(!logs.join("").includes(FILE_TEXT));
    });

    test("a reply that isn't the contract's shape leaves the files skipped as no_summary, never raw", async () => {
      summarizerReply = () => new Response("not json", { status: 200 });
      const { result } = await summarize({ files: [file("a.md")] });
      assert.notEqual(result.isError, true);
      assert.deepEqual(summarizeBody(result), {
        documents: [],
        skipped: [
          {
            share: "notes",
            host: "host-a",
            path: "a.md",
            reason: "no_summary",
          },
        ],
      });
    });

    test("none of it reconnects or blames Constellation", async () => {
      summarizerReply = () => Response.json({}, { status: 403 });
      const { credentials } = await summarize({ files: [file("a.md")] });
      assert.deepEqual(credentials.reconnects, []);
    });
  });

  test("without a summarizer configured the tool doesn't exist, so file text is never read", async () => {
    serveFile(
      { type: "file", size: 1 },
      { content: FILE_TEXT, total_lines: 1 },
    );
    const { client } = await connect({});
    const result = await client.callTool({
      name: "files_summarize",
      arguments: { files: [file("a.md")] },
    });
    assert.equal(result.isError, true);
    assert.equal(fake.calls.filter((c) => c.tool === "read_file").length, 0);
  });
});

describe("host on files tools", () => {
  const twoHosts = () =>
    fake.on("list_shares", () => ({
      shares: [
        { share: "notes", host: "host-a" },
        { share: "notes", host: "host-b" },
        { share: "docs", host: "host-b" },
      ],
    }));

  test("a host that list_shares reported goes out with each result and is used upstream", async () => {
    fake.on("find_files", () => ({ matches: ["a.md"], truncated: false }));
    const { result } = await search({
      pattern: "*",
      by: "name",
      shares: ["notes"],
    });
    assert.deepEqual(searchBody(result).results, [
      { share: "notes", host: "host-a", path: "a.md" },
    ]);
  });

  test("with no host from list_shares the key is absent everywhere, never null or empty", async () => {
    fake.on("list_shares", () => ({
      shares: [{ share: "notes" }, { share: "docs", host: "" }],
    }));
    fake.on("find_files", () => ({ matches: ["a.md"], truncated: false }));
    fake.on("grep_files", () => ({
      results: [{ file: "a.md", matches: [{ line: 1, text: "x" }] }],
      truncated: false,
    }));
    for (const by of ["name", "content"] as const) {
      const { result } = await search({ pattern: "*", by });
      assert.doesNotMatch(textOf(result), /host/);
      assert.equal(searchBody(result).results.length, 2);
    }
    for (const call of fake.wire) assert.equal("host" in call.args, false);

    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    fake.wire = [];
    const { result } = await summarize({
      files: [
        { share: "notes", path: "a.md" },
        { share: "nope", path: "b.md" },
      ],
    });
    assert.doesNotMatch(textOf(result), /host/);
    assert.equal(summarizeBody(result).documents.length, 1);
    for (const call of fake.wire) assert.equal("host" in call.args, false);
  });

  test("search: two hosts with the same share name both appear, each with its own host", async () => {
    twoHosts();
    fake.on("find_files", (args) => ({
      matches: [`${String(args.host)}.md`],
      truncated: false,
    }));
    const { result } = await search({
      pattern: "*.md",
      by: "name",
      shares: ["notes"],
    });
    assert.deepEqual(searchBody(result).results, [
      { share: "notes", host: "host-a", path: "host-a.md" },
      { share: "notes", host: "host-b", path: "host-b.md" },
    ]);
  });

  test("summarize: an explicit host picks the share on that host", async () => {
    twoHosts();
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    const { result } = await summarize({
      files: [{ share: "notes", host: "host-b", path: "a.md" }],
    });
    for (const call of fake.wire.filter((c) => c.tool !== "list_shares"))
      assert.equal(call.args.host, "host-b");
    assert.deepEqual(summarizeBody(result), {
      documents: [
        {
          share: "notes",
          host: "host-b",
          path: "a.md",
          summary: `${SUMMARY} 0`,
          truncated: false,
        },
      ],
      skipped: [],
    });
  });

  test("summarize: a share name on two hosts with no host given is skipped as ambiguous_share, not guessed", async () => {
    twoHosts();
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    const { result } = await summarize({
      files: [
        { share: "notes", path: "a.md" },
        { share: "docs", path: "b.md" },
      ],
    });
    assert.deepEqual(summarizeBody(result).skipped, [
      { share: "notes", path: "a.md", reason: "ambiguous_share" },
    ]);
    assert.deepEqual(
      summarizeBody(result).documents.map((d) => [d.share, d.host]),
      [["docs", "host-b"]],
    );
    assert.equal(fake.calls.filter((c) => c.tool === "file_info").length, 1);
  });

  test("summarize: a host list_shares doesn't know for that share is unknown_share, and is echoed", async () => {
    twoHosts();
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    const { result } = await summarize({
      files: [
        { share: "notes", host: "host-z", path: "a.md" },
        { share: "docs", host: "host-a", path: "b.md" },
      ],
    });
    assert.deepEqual(summarizeBody(result).skipped, [
      { share: "notes", host: "host-z", path: "a.md", reason: "unknown_share" },
      { share: "docs", host: "host-a", path: "b.md", reason: "unknown_share" },
    ]);
    assert.equal(fake.calls.filter((c) => c.tool === "file_info").length, 0);
    assert.equal(summarizerCalls.length, 0);
  });

  test("the input host is a string of 1 to 255 characters", async () => {
    serveFile({ type: "file", size: 1 }, { content: "hello", total_lines: 1 });
    const { client } = await connect({ summarizer: true });
    for (const host of ["", "h".repeat(256), 5]) {
      const result = await client.callTool({
        name: "files_summarize",
        arguments: { files: [{ share: "notes", host, path: "a.md" }] },
      });
      assert.equal(result.isError, true);
    }
    const ok = await client.callTool({
      name: "files_summarize",
      arguments: {
        files: [{ share: "notes", host: "h".repeat(255), path: "a.md" }],
      },
    });
    assert.notEqual(ok.isError, true);
  });
});

describe("upstream failures", () => {
  const calls = [
    ["files_search", { pattern: "*", by: "name" }],
    ["files_summarize", { files: [{ share: "notes", path: "a.md" }] }],
  ] as const;

  for (const [name, args] of calls) {
    test(`${name}: a 401 on the handshake asks accounts to check the connection and answers with the reconnect message`, async () => {
      fake.failAll = 401;
      const { client, credentials } = await connect({ summarizer: true });
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.equal(textOf(result), RECONNECT_MESSAGE);
      assert.deepEqual(credentials.reconnects, [
        { authorization: INTERNAL, connector: "constellation" },
      ]);
      assert.ok(!textOf(result).includes("leaked"));
    });

    test(`${name}: a 401 on the call itself does the same`, async () => {
      fake.failToolCalls = 401;
      const { client, credentials } = await connect({ summarizer: true });
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true);
      assert.equal(textOf(result), RECONNECT_MESSAGE);
      assert.equal(credentials.reconnects.length, 1);
    });

    test(`${name}: any other upstream failure is a generic message, not a reconnect, and the upstream text stays out`, async () => {
      for (const status of [403, 500, 503]) {
        fake.failAll = status;
        const { client, credentials } = await connect({ summarizer: true });
        const result = await client.callTool({ name, arguments: args });
        assert.equal(result.isError, true);
        assert.equal(textOf(result), "Constellation is unavailable right now.");
        assert.deepEqual(credentials.reconnects, []);
      }
      assert.ok(!logs.join("").includes("leaked"));
      assert.ok(!logs.join("").includes("/private"));
    });
  }

  test("an unreachable upstream is the generic message", async () => {
    const credentials = fakeCredentials({
      constellation: {
        accessToken: ACCESS_TOKEN,
        upstreamUrl: "http://127.0.0.1:1/mcp",
        tools: ALLOWED,
      },
    });
    const server = await createHandlers(testConfig(), catalog, {
      verifier: { verify: () => Promise.resolve({ subject: "user-1" }) },
      credentials,
    }).buildServer(principal);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test-client", version: "0" });
    await client.connect(clientSide);
    const result = await client.callTool({
      name: "files_search",
      arguments: { pattern: "*", by: "name" },
    });
    assert.equal(textOf(result), "Constellation is unavailable right now.");
    assert.deepEqual(credentials.reconnects, []);
  });

  test("the person's access token is the bearer upstream, and nowhere else", async () => {
    fake.on("find_files", () => ({ matches: [], truncated: false }));
    await search({ pattern: "*", by: "name" });
    assert.ok(fake.authorizations.length > 0);
    for (const authorization of fake.authorizations)
      assert.equal(authorization, `Bearer ${ACCESS_TOKEN}`);
  });
});

describe("logs", () => {
  test("carry connector, operation, status, ms and counts; never patterns, paths, file text, summaries or tokens", async () => {
    fake.on("grep_files", () => ({
      results: [
        {
          file: "private/secret-path.md",
          matches: [{ line: 1, text: FILE_TEXT }],
        },
      ],
      truncated: false,
    }));
    serveFile(
      { type: "file", size: 1 },
      { content: FILE_TEXT, total_lines: 1 },
    );
    await search({ pattern: PATTERN, by: "content" });
    await summarize({
      files: [{ share: "notes", path: "private/secret-path.md" }],
      question: PATTERN,
    });
    const all = logs.join("\n");
    for (const secret of [
      PATTERN,
      FILE_TEXT,
      SUMMARY,
      ACCESS_TOKEN,
      "secret-path",
      INTERNAL,
    ])
      assert.ok(!all.includes(secret), `logged ${secret}`);
    const events = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const searched = events.find((e) => e.event === "files_search");
    assert.equal(searched?.connector, "constellation");
    assert.equal(searched?.status, "ok");
    assert.equal(typeof searched?.ms, "number");
    assert.equal(searched?.results, 3);
    const summarized = events.find((e) => e.event === "files_summarize");
    assert.equal(summarized?.summarized, 1);
  });

  test("a failure is logged with its status and no cause", async () => {
    fake.failAll = 500;
    await search({ pattern: PATTERN, by: "name" });
    const failed = logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.event === "files_search");
    assert.equal(failed?.status, "failed");
    assert.ok(!logs.join("").includes(PATTERN));
  });
});

describe("cutUtf8", () => {
  test("keeps whole characters: a cut inside a multi-byte character drops it", () => {
    // é is 2 bytes, € is 3, the emoji is 4.
    assert.deepEqual(cutUtf8("abcdé", 5), { text: "abcd", cut: true });
    assert.deepEqual(cutUtf8("abcdé", 6), { text: "abcdé", cut: false });
    assert.deepEqual(cutUtf8("ab€c", 3), { text: "ab", cut: true });
    assert.deepEqual(cutUtf8("ab€c", 4), { text: "ab", cut: true });
    assert.deepEqual(cutUtf8("ab€c", 5), { text: "ab€", cut: true });
    assert.deepEqual(cutUtf8("ab\u{1F600}", 4), { text: "ab", cut: true });
    assert.deepEqual(cutUtf8("ab\u{1F600}", 5), { text: "ab", cut: true });
    assert.deepEqual(cutUtf8("ab\u{1F600}", 6), {
      text: "ab\u{1F600}",
      cut: false,
    });
  });

  test("never returns text that decodes to a replacement character", () => {
    const text = "é€\u{1F600}".repeat(20);
    for (let max = 0; max < 60; max++)
      assert.ok(!cutUtf8(text, max).text.includes("�"), `max ${max}`);
  });

  test("text within the limit is untouched", () => {
    assert.deepEqual(cutUtf8("hello", 5), { text: "hello", cut: false });
    assert.deepEqual(cutUtf8("", 0), { text: "", cut: false });
  });
});

describe("response ceiling", () => {
  test("is the larger of 4 documents plus 64 KiB and 256 KiB", () => {
    assert.equal(responseCeiling(100), 256 * 1024);
    assert.equal(responseCeiling(16_384), 256 * 1024);
    assert.equal(responseCeiling(100_000), 4 * 100_000 + 64 * 1024);
  });

  test("a declared length over the ceiling is refused before reading", async () => {
    const base = (() =>
      Promise.resolve(
        new Response("tiny", { headers: { "content-length": "999" } }),
      )) as typeof fetch;
    await assert.rejects(ceilingFetch(base, 100)("http://x.invalid"));
  });

  test("a stream that passes the ceiling errors mid-body", async () => {
    const base = (() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(60));
              controller.enqueue(new Uint8Array(60));
              controller.close();
            },
          }),
        ),
      )) as typeof fetch;
    const response = await ceilingFetch(base, 100)("http://x.invalid");
    await assert.rejects(response.arrayBuffer());
  });

  test("a body within the ceiling passes through whole, with its status and headers", async () => {
    const base = (() =>
      Promise.resolve(
        new Response("hello", { status: 201, headers: { "x-a": "b" } }),
      )) as typeof fetch;
    const response = await ceilingFetch(base, 100)("http://x.invalid");
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("x-a"), "b");
    assert.equal(await response.text(), "hello");
  });

  test("a response with no body (204) is returned as it is", async () => {
    const base = (() =>
      Promise.resolve(new Response(null, { status: 204 }))) as typeof fetch;
    assert.equal(
      (await ceilingFetch(base, 100)("http://x.invalid")).status,
      204,
    );
  });
});
