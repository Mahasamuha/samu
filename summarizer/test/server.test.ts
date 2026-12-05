import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { HttpError, SERVICE_TOKEN_HEADER } from "@samu/server-kit";
import {
  captureLogs,
  listen,
  type LocalServer,
} from "@samu/server-kit/testing";
import { createHandler } from "../src/server.js";
import {
  fakeVerifier,
  fakeVirtualKeys,
  INTERNAL,
  MCP_TOKEN,
  modelReply,
  initOf,
  testConfig,
  urlOf,
  VIRTUAL_KEY,
} from "./helpers.js";

const QUESTION = "secret-question-text";
const LABEL = "secret/label.md";
const TEXT = "secret document text";
const SUMMARY = "secret summary text";

const summariesJson = (ids: string[]) =>
  JSON.stringify({
    summaries: ids.map((id) => ({ id, summary: SUMMARY })),
  });

interface Model {
  calls: Array<{ url: string; authorization: string }>;
  reply: () => Response;
}

describe("summarizer server", () => {
  let local: LocalServer;
  let verifier: ReturnType<typeof fakeVerifier>;
  let keys: ReturnType<typeof fakeVirtualKeys>;
  let keyBehavior: () => string;
  let model: Model;

  const doc = (id: string, text = TEXT) => ({
    id,
    label: LABEL,
    text,
    truncated: false,
  });

  const post = (
    body: unknown,
    init: { token?: string | null; auth?: string | null } = {},
  ) =>
    fetch(`${local.url}/summarize`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: {
        ...(init.token === null
          ? {}
          : { [SERVICE_TOKEN_HEADER]: init.token ?? MCP_TOKEN }),
        ...(init.auth === null ? {} : { authorization: init.auth ?? INTERNAL }),
      },
    });

  const reasonOf = async (res: Response) =>
    ((await res.json()) as { error: { reason: string } }).error.reason;

  before(async () => {
    const config = testConfig();
    local = await listen(
      (req, res) =>
        void createHandler(config, {
          verifier: {
            verify: (authorization) => verifier.verify(authorization),
          },
          virtualKeys: {
            get: (subject, authorization) => keys.get(subject, authorization),
            drop: (subject) => keys.drop(subject),
          },
          fetchFn: (input, init) => {
            const { headers } = initOf(init);
            model.calls.push({
              url: urlOf(input),
              authorization: headers.authorization as string,
            });
            return Promise.resolve(model.reply());
          },
        })(req, res),
    );
  });
  after(() => local.close());

  let logs: string[];
  beforeEach(() => {
    verifier = fakeVerifier();
    keyBehavior = () => VIRTUAL_KEY;
    keys = fakeVirtualKeys(() => keyBehavior());
    model = {
      calls: [],
      reply: () => Response.json(modelReply(summariesJson(["1", "2"]))),
    };
    logs = captureLogs();
  });

  test("GET /healthz is open; anything else is 404", async () => {
    const health = await fetch(`${local.url}/healthz`);
    assert.deepEqual(await health.json(), { status: "ok", version: "test" });
    assert.equal((await fetch(`${local.url}/summarize`)).status, 404);
    assert.equal((await fetch(`${local.url}/other`)).status, 404);
  });

  test("summarizes through the filter with the asking person's key", async () => {
    const res = await post({
      question: QUESTION,
      documents: [doc("1"), doc("2")],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      summaries: [
        { id: "1", summary: SUMMARY },
        { id: "2", summary: SUMMARY },
      ],
    });
    assert.deepEqual(keys.gets, ["sub-1"]);
    assert.deepEqual(model.calls, [
      {
        url: "http://filter.invalid/v1/responses",
        authorization: `Bearer ${VIRTUAL_KEY}`,
      },
    ]);
  });

  test("a missing or wrong service token is 401, and nothing else is called", async () => {
    for (const token of [null, "", "wrong", `${MCP_TOKEN}x`]) {
      const res = await post({ documents: [doc("1")] }, { token });
      assert.equal(res.status, 401);
      assert.equal(await reasonOf(res), "unauthorized");
    }
    assert.deepEqual(verifier.calls, []);
    assert.deepEqual(keys.gets, []);
    assert.deepEqual(model.calls, []);
  });

  test("a missing or invalid internal token is 401 and the key is never looked up", async () => {
    for (const auth of [null, "Bearer wrong"]) {
      const res = await post({ documents: [doc("1")] }, { auth });
      assert.equal(res.status, 401);
      assert.equal(await reasonOf(res), "unauthorized");
    }
    assert.deepEqual(keys.gets, []);
    assert.deepEqual(model.calls, []);
  });

  test("input over a limit is refused before any accounts or model call", async () => {
    const config = testConfig();
    const tooMany = [doc("1"), doc("2"), doc("3"), doc("4")];
    const tooBig = [doc("1", "x".repeat(config.maxInputBytes + 1))];
    const bigAcrossDocs = [
      doc("1", "x".repeat(600)),
      doc("2", "x".repeat(401)),
    ];
    // Bytes, not characters: 334 three-byte characters are 1002 bytes.
    const multibyte = [doc("1", "€".repeat(334))];
    const cases: Array<[string, unknown]> = [
      ["count", { documents: tooMany }],
      ["bytes", { documents: tooBig }],
      ["bytes across documents", { documents: bigAcrossDocs }],
      ["bytes, multibyte", { documents: multibyte }],
      ["question", { question: "q".repeat(501), documents: [doc("1")] }],
      ["label", { documents: [{ ...doc("1"), label: "l".repeat(513) }] }],
    ];
    for (const [name, body] of cases) {
      const res = await post(body);
      assert.equal(res.status, 413, name);
      assert.equal(await reasonOf(res), "payload_too_large", name);
    }
    assert.deepEqual(verifier.calls, []);
    assert.deepEqual(keys.gets, []);
    assert.deepEqual(model.calls, []);
  });

  test("input exactly at the limits is accepted", async () => {
    model.reply = () => Response.json(modelReply(summariesJson(["1", "2"])));
    const res = await post({
      question: "q".repeat(500),
      documents: [doc("1", "x".repeat(600)), doc("2", "x".repeat(400))],
    });
    assert.equal(res.status, 200);
  });

  test("a request at every limit with escape-heavy fields is accepted", async () => {
    // A control character is six bytes of JSON each (\u0001), the worst case the body cap allows for.
    model.reply = () =>
      Response.json(modelReply(summariesJson(["1", "2", "3"])));
    const control = "\u0001";
    const idOf = (last: string) => control.repeat(63) + last;
    const ids = [idOf("1"), idOf("2"), idOf("3")];
    model.reply = () => Response.json(modelReply(summariesJson(ids)));
    const body = JSON.stringify({
      question: control.repeat(500),
      documents: ids.map((id, i) => ({
        id,
        label: control.repeat(512),
        text: control.repeat(i === 0 ? 334 : 333),
        truncated: false,
      })),
    });
    assert.ok(body.length > 6 * (1000 + 500), "escaped body is large");
    const res = await post(body);
    assert.equal(res.status, 200);
  });

  test("a body far over the limit is 413 without being read", async () => {
    const res = await post({
      documents: [doc("1", "x".repeat(100_000 * 6))],
    });
    assert.equal(res.status, 413);
    assert.deepEqual(keys.gets, []);
  });

  test("malformed requests are 400 invalid_body", async () => {
    const bad: unknown[] = [
      "not json",
      [],
      {},
      { documents: [] },
      { documents: "x" },
      { question: 5, documents: [doc("1")] },
      { documents: [{ id: "1", label: "l", text: "t" }] },
      { documents: [{ ...doc("1"), id: "" }] },
      { documents: [doc("1"), doc("1")] },
      { documents: [null] },
      { documents: [doc("1", "")] },
      { documents: [doc("1", " \n\t ")] },
    ];
    for (const body of bad) {
      const res = await post(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(await reasonOf(res), "invalid_body");
    }
    assert.deepEqual(model.calls, []);
    assert.deepEqual(verifier.calls, []);
    assert.deepEqual(keys.gets, []);
  });

  test("no_model_access passes through as 403 and the model is never called", async () => {
    keyBehavior = () => {
      throw new HttpError(
        403,
        "No language model access",
        {},
        "no_model_access",
      );
    };
    const res = await post({ documents: [doc("1")] });
    assert.equal(res.status, 403);
    assert.equal(await reasonOf(res), "no_model_access");
    assert.deepEqual(model.calls, []);
  });

  test("accounts unavailable is 503", async () => {
    keyBehavior = () => {
      throw new HttpError(503, "down", {}, "accounts_unavailable");
    };
    const res = await post({ documents: [doc("1")] });
    assert.equal(res.status, 503);
    assert.equal(await reasonOf(res), "accounts_unavailable");
  });

  test("a Bifrost 401 or 403 drops the cached key and is 502", async () => {
    for (const status of [401, 403]) {
      keys.drops.length = 0;
      model.reply = () => new Response("{}", { status });
      const res = await post({ documents: [doc("1")] });
      assert.equal(res.status, 502, `bifrost ${status}`);
      assert.equal(await reasonOf(res), "upstream_unavailable");
      assert.deepEqual(keys.drops, ["sub-1"]);
    }
    keys.drops.length = 0;
    model.reply = () => new Response("{}", { status: 500 });
    assert.equal((await post({ documents: [doc("1")] })).status, 502);
    assert.deepEqual(keys.drops, [], "a 500 keeps the key");
  });

  test("unparseable model output is 502 upstream_unavailable", async () => {
    model.reply = () => Response.json(modelReply("I cannot do that."));
    const res = await post({ documents: [doc("1")] });
    assert.equal(res.status, 502);
    assert.equal(await reasonOf(res), "upstream_unavailable");
  });

  test("logs the counts, never the question, labels, text, summaries, tokens or key", async () => {
    await post({ question: QUESTION, documents: [doc("1"), doc("2")] });
    // A failure path too: its log lines must be as clean.
    model.reply = () => Response.json(modelReply("secret garbage output"));
    await post({ question: QUESTION, documents: [doc("1")] });
    model.reply = () => new Response("{}", { status: 401 });
    await post({ question: QUESTION, documents: [doc("1")] });

    const entries = logs.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    const summarize = entries.filter((e) => e.event === "summarize");
    assert.equal(summarize.length, 1);
    assert.deepEqual(
      { ...summarize[0], time: undefined, ms: undefined },
      {
        time: undefined,
        event: "summarize",
        subject: "sub-1",
        documents: 2,
        bytes: 2 * Buffer.byteLength(TEXT),
        ms: undefined,
        inputTokens: 120,
        outputTokens: 30,
      },
    );
    assert.equal(typeof summarize[0]?.ms, "number");
    const all = logs.join("\n");
    for (const secret of [
      QUESTION,
      LABEL,
      TEXT,
      SUMMARY,
      "secret garbage output",
      VIRTUAL_KEY,
      INTERNAL,
      MCP_TOKEN,
    ])
      assert.ok(!all.includes(secret), `log leaked ${secret}`);
  });
});
