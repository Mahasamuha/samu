import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { HttpError } from "../src/errors.js";
import {
  header,
  parseJsonObject,
  pathname,
  readBody,
  respondWithError,
  sendError,
  sendJson,
} from "../src/http.js";
import { listen, type LocalServer } from "../src/testing/index.js";

describe("responses", () => {
  let local: LocalServer;
  let handler: Parameters<typeof listen>[0];

  before(async () => {
    local = await listen((req, res) => handler(req, res));
  });
  after(() => local.close());

  test("sendJson writes JSON with no-store; extra headers win", async () => {
    handler = (_req, res) =>
      sendJson(
        res,
        201,
        { a: 1 },
        { "cache-control": "max-age=1", "x-a": "b" },
      );
    const res = await fetch(local.url);
    assert.equal(res.status, 201);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("cache-control"), "max-age=1");
    assert.equal(res.headers.get("x-a"), "b");
    assert.deepEqual(await res.json(), { a: 1 });
  });

  test("sendError writes the envelope with the error's headers", async () => {
    handler = (_req, res) =>
      sendError(res, new HttpError(429, "Slow down", { "retry-after": "3" }));
    const res = await fetch(local.url);
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("retry-after"), "3");
    assert.deepEqual(await res.json(), {
      error: { message: "Slow down", code: 429, reason: "rate_limited" },
    });
  });

  test("respondWithError renders an HttpError and hides anything else behind a logged 500", async (t) => {
    const logged: string[] = [];
    t.mock.method(console, "log", (line: string) => void logged.push(line));
    handler = (req, res) =>
      void respondWithError(
        res,
        req.url === "/http"
          ? new HttpError(404, "Nope")
          : new Error("secret path /x"),
        { requestId: "r1" },
      );
    const known = await fetch(`${local.url}/http`);
    assert.equal(known.status, 404);
    assert.equal(logged.length, 0);

    const unknown = await fetch(`${local.url}/other`);
    assert.equal(unknown.status, 500);
    assert.deepEqual(await unknown.json(), {
      error: { message: "Internal error", code: 500, reason: "internal_error" },
    });
    const line = JSON.parse(logged[0] ?? "{}") as Record<string, string>;
    assert.equal(line.event, "unhandled_error");
    assert.equal(line.requestId, "r1");
    assert.match(line.error ?? "", /secret path/);
  });

  test("respondWithError destroys a response that has already started", async () => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write("partial");
      respondWithError(res, new HttpError(500, "late"));
    };
    await assert.rejects(async () => (await fetch(local.url)).text());
  });
});

describe("request reading", () => {
  let local: LocalServer;
  let seen: { status: number; body?: string; reason?: string };

  before(async () => {
    local = await listen((req, res) => {
      void readBody(req, 10).then(
        (body) => {
          seen = { status: 200, body: body.toString() };
          res.end();
        },
        (e: unknown) => {
          seen = {
            status: (e as HttpError).status,
            reason: (e as HttpError).reason,
          };
          sendError(res, e as HttpError);
        },
      );
    });
  });
  after(() => local.close());

  test("readBody returns a body within the limit", async () => {
    await fetch(local.url, { method: "POST", body: "0123456789" });
    assert.deepEqual(seen, { status: 200, body: "0123456789" });
  });

  test("readBody rejects with 413 and closes the connection when over the limit", async () => {
    const res = await fetch(local.url, { method: "POST", body: "0123456789a" });
    assert.equal(res.status, 413);
    assert.equal(res.headers.get("connection"), "close");
    assert.equal(seen.reason, "payload_too_large");
  });

  test("readBody trusts content-length for an early reject, before reading anything", async () => {
    const req = {
      headers: { "content-length": "50" },
      [Symbol.asyncIterator]: () => {
        throw new Error("the body must not be read");
      },
    } as unknown as Parameters<typeof readBody>[0];
    await assert.rejects(
      readBody(req, 10),
      (e) => e instanceof HttpError && e.status === 413,
    );
  });
});

test("parseJsonObject accepts objects only", () => {
  assert.deepEqual(parseJsonObject(Buffer.from('{"a":1}')), { a: 1 });
  for (const bad of ["{nope", "[]", "null", "1", '"s"'])
    assert.throws(
      () => parseJsonObject(Buffer.from(bad)),
      (e) => e instanceof HttpError && e.status === 400,
      bad,
    );
});

test("pathname reads the raw target: no query, and a doubled slash stays doubled", () => {
  const req = (url?: string) => ({ url }) as Parameters<typeof pathname>[0];
  assert.equal(pathname(req("/a/b?x=1")), "/a/b");
  assert.equal(pathname(req("//healthz")), "//healthz");
  assert.equal(pathname(req(undefined)), "/");
});

test("header returns a single string value only", () => {
  const req = {
    headers: { a: "x", b: ["y", "z"] },
  } as unknown as Parameters<typeof header>[0];
  assert.equal(header(req, "a"), "x");
  assert.equal(header(req, "b"), undefined);
  assert.equal(header(req, "c"), undefined);
});
