// End-to-end tests: the real gateway process (src/index.ts reads its config at import time) against local fake
// identity-provider and upstream servers.
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { clientMetadataUrl, SERVICE_TOKEN_HEADER } from "@samu/server-kit";
import {
  jwksServer,
  listen,
  makeKey,
  readAll,
  signInternalToken,
  signToken,
  waitFor,
  type Handler,
  type LocalServer,
  type TestKey,
} from "@samu/server-kit/testing";
import { startGateway, type RunningGateway } from "./helpers.js";

const PHONE_TOKEN_MARKER = "phone-token";
const VIRTUAL_KEY = "vk-test-secret";
const INTERNAL_TOKEN = "internal-token-test";

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

describe("gateway", () => {
  let key: TestKey;
  let idp: LocalServer;
  let token: string;
  let tmp: string;

  const cleanups: Array<() => Promise<void>> = [];
  before(async () => {
    key = await makeKey();
    idp = await jwksServer([key]);
    token = await signToken(key, { sub: PHONE_TOKEN_MARKER });
    tmp = await mkdtemp(path.join(tmpdir(), "gateway-test-"));
  });
  after(async () => {
    await idp.close();
    await rm(tmp, { recursive: true, force: true });
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  async function upstream(handler: Handler): Promise<LocalServer> {
    const server = await listen(handler);
    cleanups.push(() => server.close());
    return server;
  }

  /** What the fake accounts service has been asked, and how it answers (changeable between requests). */
  interface FakeAccounts {
    seen: Seen[];
    respond: Handler;
    url: string;
  }
  /** The default fake accounts: a virtual key for the lookup, an internal token for the exchange. */
  const keyAnswer: Handler = (req, res) => {
    const reply =
      req.url === "/internal/token-exchange"
        ? {
            token: INTERNAL_TOKEN,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        : { virtualKey: VIRTUAL_KEY };
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(reply));
  };

  async function fakeAccounts(): Promise<FakeAccounts> {
    const fake: FakeAccounts = { seen: [], respond: keyAnswer, url: "" };
    const server = await upstream((req, res) => {
      fake.seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: "",
      });
      fake.respond(req, res);
    });
    fake.url = server.url;
    return fake;
  }

  async function gateway(
    env: Record<string, string> = {},
  ): Promise<RunningGateway & { logDir: string; accounts: FakeAccounts }> {
    const logDir = await mkdtemp(path.join(tmp, "logs-"));
    const accounts = await fakeAccounts();
    const gw = await startGateway(idp.url, {
      LOG_DIR: logDir,
      LOG_BODY_RETENTION: "0",
      UPSTREAM_URL: "http://127.0.0.1:1",
      ACCOUNTS_URL: accounts.url,
      LOG_BODY_SUBJECTS: PHONE_TOKEN_MARKER,
      ...env,
    });
    cleanups.push(() => gw.stop());
    return Object.assign(gw, { logDir, accounts });
  }

  /** An upstream that records what it receives and answers with `respond`. */
  async function recordingUpstream(
    respond: Handler = (_req, res) =>
      void res.writeHead(200, { "content-type": "application/json" }).end("{}"),
  ) {
    const seen: Seen[] = [];
    // The handler type returns void, so the async work is detached; readAll can't fail on a local request.
    const server = await upstream((req, res) => {
      void readAll(req).then((body) => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: body.toString("utf8"),
        });
        respond(req, res);
      });
    });
    return { server, seen };
  }

  const post = (
    gw: RunningGateway,
    route: string,
    body: unknown = { input: "hi" },
    headers: Record<string, string> = {},
  ) =>
    fetch(gw.url + route, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  describe("route allowlist", () => {
    test("GET /healthz needs no token and reports the version", async () => {
      const gw = await gateway({ SAMU_VERSION: "9.8.7" });
      const res = await fetch(`${gw.url}/healthz`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: "ok", version: "9.8.7" });
    });

    test("the version defaults to dev", async () => {
      const gw = await gateway();
      assert.equal(
        (
          (await (await fetch(`${gw.url}/healthz`)).json()) as {
            version: string;
          }
        ).version,
        "dev",
      );
    });

    test("anything outside the allowlist is 404, even with a valid token", async () => {
      const up = await recordingUpstream();
      const mcp = await recordingUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        MCP_URL: mcp.server.url,
      });
      const auth = { authorization: `Bearer ${token}` };

      const attempts: Array<[string, string]> = [
        ["POST", "/healthz"],
        ["GET", "/v1/responses"],
        ["PUT", "/v1/responses"],
        ["DELETE", "/mcp"],
        ["GET", "/mcp"],
        ["POST", "/v1/chat/completions"],
        ["POST", "/v1/models"],
        ["POST", "/"],
        ["GET", "/"],
        ["POST", "/v1/responses/"],
        ["POST", "/V1/responses"],
        ["POST", "/v1/responses/extra"],
        ["POST", "/mcp/extra"],
        ["GET", "/metrics"],
        ["GET", "/healthz/"],
        ["POST", "/connectors"],
        ["GET", "/connectors/"],
        ["GET", "/credentials/brave"],
        ["POST", "/credentials/brave"],
        ["PUT", "/credentials/Brave"],
        ["PUT", "/credentials/1brave"],
        ["PUT", "/credentials/brave/extra"],
        ["PUT", "/credentials/"],
        ["DELETE", "/credentials"],
        ["PUT", "/grants"],
        ["DELETE", "/grants"],
        ["POST", "/grants/6f1c2d3e-0b9e-4a71-8d11-123456789abc"],
        ["GET", "/grants/6f1c2d3e-0b9e-4a71-8d11-123456789abc"],
        ["DELETE", "/grants/not-a-uuid"],
        ["DELETE", "/grants/6f1c2d3e-0b9e-4a71-8d11-123456789abc/extra"],
        ["GET", "/connect/plex/start"],
        ["PUT", "/connect/plex/start"],
        ["POST", "/connect/Plex/start"],
        ["POST", "/connect/plex/start/extra"],
        ["POST", "/connect//start"],
        ["POST", "/connect/callback"],
        ["GET", "/connect"],
        ["GET", "/connect/callback"],
        ["GET", "/connect/callback/extra"],
        ["GET", "/connect/plex/finish"],
        ["POST", "/connect/Plex/finish"],
        ["POST", "/connect/plex/finish/extra"],
        ["POST", "/oauth/client-metadata.json"],
        ["GET", "/oauth/client-metadata"],
        ["GET", "/oauth/client-metadata.json/x"],
        ["GET", "/internal/virtual-key"],
        ["POST", "/internal/token-exchange"],
        ["POST", "/internal/resolve"],
        ["GET", "/internal/signing-keys"],
      ];
      for (const [method, route] of attempts) {
        const res = await fetch(gw.url + route, {
          method,
          headers: auth,
          body: method === "POST" ? "{}" : undefined,
        });
        assert.equal(res.status, 404, `${method} ${route}`);
      }
      assert.equal(
        up.seen.length + mcp.seen.length + gw.accounts.seen.length,
        0,
        "nothing reached an upstream",
      );
    });

    test("a double-slash path is not read as an allowlisted route", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      // fetch normalizes the URL, so send the raw request target over a plain socket.
      const { connect } = await import("node:net");
      const status = await new Promise<string>((resolve, reject) => {
        const socket = connect(
          Number(new URL(gw.url).port),
          "127.0.0.1",
          () => {
            socket.write(
              `POST //v1/responses HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${token}\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`,
            );
          },
        );
        socket.once("data", (d) =>
          resolve(d.toString().split("\r\n")[0] ?? ""),
        );
        socket.once("error", reject);
      });
      assert.match(status, /404/);
      assert.equal(up.seen.length, 0);
    });

    test("/mcp is 404 when no MCP server is configured", async () => {
      const gw = await gateway();
      assert.equal((await post(gw, "/mcp")).status, 404);
    });

    test("a query string does not change which route matches", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      assert.equal((await post(gw, "/v1/responses?x=1")).status, 200);
      assert.equal(
        up.seen[0]?.url,
        "/v1/responses",
        "the query is not forwarded",
      );
    });

    test("allowlisted routes require a valid token", async () => {
      const up = await recordingUpstream();
      const mcp = await recordingUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        MCP_URL: mcp.server.url,
      });
      const bad = await signToken(await makeKey("other"), {});
      for (const route of ["/v1/responses", "/mcp"]) {
        for (const authorization of [
          undefined,
          "Bearer",
          "Bearer garbage",
          `Bearer ${bad}`,
        ]) {
          const res = await fetch(gw.url + route, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(authorization ? { authorization } : {}),
            },
            body: "{}",
          });
          assert.equal(
            res.status,
            401,
            `${route} with ${String(authorization)}`,
          );
          assert.ok(res.headers.get("www-authenticate"));
        }
      }
      assert.equal(up.seen.length + mcp.seen.length, 0);
    });
  });

  describe("request handling", () => {
    test("rejects bodies that are not a JSON object", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      for (const body of ["not json", "[1,2]", "null", "42", ""]) {
        assert.equal(
          (await post(gw, "/v1/responses", body)).status,
          400,
          `body ${body}`,
        );
      }
      assert.equal(up.seen.length, 0);
    });

    test("rejects bodies over the size limit with 413", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        MAX_BODY_BYTES: "100",
      });
      const res = await post(gw, "/v1/responses", { input: "x".repeat(500) });
      assert.equal(res.status, 413);
      assert.equal(up.seen.length, 0);
      assert.equal(
        (await post(gw, "/v1/responses", { input: "ok" })).status,
        200,
      );
    });

    test("rate-limits per subject with 429 and a retry-after", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        RATE_LIMIT_BURST: "2",
        RATE_LIMIT_PER_MINUTE: "1",
      });
      assert.equal((await post(gw, "/v1/responses")).status, 200);
      assert.equal((await post(gw, "/v1/responses")).status, 200);
      const limited = await post(gw, "/v1/responses");
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get("retry-after")) > 0);

      const otherUser = await signToken(key, { sub: "someone-else" });
      const res = await post(
        gw,
        "/v1/responses",
        { input: "hi" },
        { authorization: `Bearer ${otherUser}` },
      );
      assert.equal(res.status, 200, "another subject has its own bucket");
    });

    test("error responses are JSON with an error message", async () => {
      const gw = await gateway();
      const res = await fetch(`${gw.url}/nope`);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      assert.deepEqual(await res.json(), {
        error: { message: "Not found", code: 404, reason: "not_found" },
      });
    });
  });

  describe("upstream request", () => {
    test("/v1/responses gets the virtual key, and the phone's token is not forwarded", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({ UPSTREAM_URL: `${up.server.url}/` });
      const res = await post(
        gw,
        "/v1/responses",
        { input: "hello", stream: true },
        {
          accept: "text/event-stream",
          cookie: "session=secret",
          "x-forwarded-for": "10.0.0.9",
          "x-custom": "1",
        },
      );
      assert.equal(res.status, 200);

      const seen = up.seen[0];
      assert.ok(seen);
      assert.equal(seen.method, "POST");
      assert.equal(seen.url, "/v1/responses");
      assert.equal(seen.headers.authorization, `Bearer ${VIRTUAL_KEY}`);
      assert.equal(seen.headers["content-type"], "application/json");
      assert.equal(seen.headers.accept, "text/event-stream");
      assert.deepEqual(JSON.parse(seen.body), { input: "hello", stream: true });
      for (const name of ["cookie", "x-forwarded-for", "x-custom"])
        assert.equal(seen.headers[name], undefined, `${name} is not forwarded`);
      assert.ok(
        !JSON.stringify(seen.headers).includes(token),
        "the phone's token never reaches upstream",
      );
    });

    test("/mcp is forwarded with an internal token instead of the phone's, and keeps the protocol version", async () => {
      const mcp = await recordingUpstream();
      const gw = await gateway({ MCP_URL: `${mcp.server.url}/` });
      const res = await post(
        gw,
        "/mcp",
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { "mcp-protocol-version": "2025-06-18" },
      );
      assert.equal(res.status, 200);

      const seen = mcp.seen[0];
      assert.ok(seen);
      assert.equal(seen.url, "/mcp");
      assert.equal(seen.headers.authorization, `Bearer ${INTERNAL_TOKEN}`);
      assert.ok(
        !JSON.stringify(seen).includes(token),
        "the phone's token never reaches MCP",
      );
      assert.equal(seen.headers["mcp-protocol-version"], "2025-06-18");
    });
  });

  describe("virtual key lookup", () => {
    const errorOf = async (res: Response) =>
      ((await res.json()) as { error: { reason: string; code: number } }).error;

    test("asks accounts with the phone's token and the service token, and caches per subject", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      assert.equal((await post(gw, "/v1/responses")).status, 200);
      assert.equal((await post(gw, "/v1/responses")).status, 200);

      assert.equal(gw.accounts.seen.length, 1, "second request hit the cache");
      const asked = gw.accounts.seen[0];
      assert.equal(asked?.method, "GET");
      assert.equal(asked?.url, "/internal/virtual-key");
      assert.equal(asked?.headers.authorization, `Bearer ${token}`);
      assert.equal(asked?.headers[SERVICE_TOKEN_HEADER], "gateway-token-test");

      const other = await signToken(key, { sub: "someone-else" });
      await post(
        gw,
        "/v1/responses",
        { input: "hi" },
        { authorization: `Bearer ${other}` },
      );
      assert.equal(
        gw.accounts.seen.length,
        2,
        "another subject looks up again",
      );
    });

    test("accounts 403 becomes 403 no_model_access and nothing reaches Bifrost", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      gw.accounts.respond = (_req, res) =>
        void res
          .writeHead(403, { "content-type": "application/json" })
          .end('{"error":{"reason":"no_model_access"}}');
      const res = await post(gw, "/v1/responses");
      assert.equal(res.status, 403);
      assert.deepEqual(await errorOf(res), {
        message: "No language model access",
        code: 403,
        reason: "no_model_access",
      });
      assert.equal(up.seen.length, 0);
    });

    test("accounts failures give 503 accounts_unavailable", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      for (const answer of [
        (_req: unknown, res: ServerResponse) => void res.writeHead(500).end(),
        (_req: unknown, res: ServerResponse) => void res.writeHead(401).end(),
        (_req: unknown, res: ServerResponse) => void res.writeHead(404).end(),
        (_req: unknown, res: ServerResponse) =>
          void res.writeHead(200).end("not json"),
        (_req: unknown, res: ServerResponse) =>
          void res.writeHead(200).end("{}"),
      ]) {
        gw.accounts.respond = answer;
        const res = await post(gw, "/v1/responses");
        assert.equal(res.status, 503);
        assert.equal((await errorOf(res)).reason, "accounts_unavailable");
      }
      assert.equal(up.seen.length, 0);

      const down = await gateway({
        UPSTREAM_URL: up.server.url,
        ACCOUNTS_URL: "http://127.0.0.1:1",
      });
      const res = await post(down, "/v1/responses");
      assert.equal(res.status, 503);
      assert.equal((await errorOf(res)).reason, "accounts_unavailable");
    });

    test("a Bifrost 401 or 403 drops the cached key, so the next request asks accounts again", async () => {
      let rejecting = true;
      const up = await recordingUpstream((_req, res) =>
        rejecting
          ? void res.writeHead(403).end("blocked")
          : void res.writeHead(200).end("{}"),
      );
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      const rejected = await post(gw, "/v1/responses");
      assert.equal(rejected.status, 502);
      assert.equal((await errorOf(rejected)).reason, "upstream_rejected");

      rejecting = false;
      gw.accounts.respond = (_req, res) =>
        void res
          .writeHead(403, { "content-type": "application/json" })
          .end("{}");
      const res = await post(gw, "/v1/responses");
      assert.equal(
        res.status,
        403,
        "the revoked key was not served from cache",
      );
      assert.equal(gw.accounts.seen.length, 2);
    });

    test("/mcp asks accounts for a token, not for a virtual key", async () => {
      const mcp = await recordingUpstream();
      const gw = await gateway({ MCP_URL: mcp.server.url });
      assert.equal((await post(gw, "/mcp")).status, 200);
      assert.deepEqual(
        gw.accounts.seen.map((s) => `${s.method} ${s.url}`),
        ["POST /internal/token-exchange"],
      );
    });
  });

  describe("internal token for /mcp", () => {
    const exchanges = (gw: { accounts: FakeAccounts }) =>
      gw.accounts.seen.filter((s) => s.url === "/internal/token-exchange");

    test("exchanges the phone's token at accounts with the service token, and caches it per subject", async () => {
      const mcp = await recordingUpstream();
      const gw = await gateway({ MCP_URL: mcp.server.url });
      assert.equal((await post(gw, "/mcp")).status, 200);
      assert.equal((await post(gw, "/mcp")).status, 200);
      assert.equal(
        exchanges(gw).length,
        1,
        "the second request used the cache",
      );
      const asked = exchanges(gw)[0];
      assert.equal(asked?.method, "POST");
      assert.equal(asked?.headers.authorization, `Bearer ${token}`);
      assert.equal(asked?.headers[SERVICE_TOKEN_HEADER], "gateway-token-test");

      const other = await signToken(key, { sub: "someone-else" });
      await post(
        gw,
        "/mcp",
        { input: "hi" },
        { authorization: `Bearer ${other}` },
      );
      assert.equal(
        exchanges(gw).length,
        2,
        "another subject has its own token",
      );
    });

    test("a token within 45 seconds of expiring is exchanged again; one with more left is reused", async () => {
      for (const [leftMs, expected] of [
        [44_000, 2],
        [50_000, 1],
      ] as const) {
        const mcp = await recordingUpstream();
        const gw = await gateway({ MCP_URL: mcp.server.url });
        gw.accounts.respond = (_req, res) =>
          void res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              token: INTERNAL_TOKEN,
              expiresAt: new Date(Date.now() + leftMs).toISOString(),
            }),
          );
        await post(gw, "/mcp");
        await post(gw, "/mcp");
        assert.equal(exchanges(gw).length, expected, `${leftMs} ms left`);
      }
    });

    test("any accounts failure, a 403 included, is 503 accounts_unavailable and MCP is never reached", async () => {
      const mcp = await recordingUpstream();
      for (const status of [403, 401, 500]) {
        const gw = await gateway({ MCP_URL: mcp.server.url });
        gw.accounts.respond = (_req, res) =>
          void res
            .writeHead(status, { "content-type": "application/json" })
            .end("{}");
        const res = await post(gw, "/mcp");
        assert.equal(res.status, 503, `accounts ${status}`);
        assert.equal(
          ((await res.json()) as { error: { reason: string } }).error.reason,
          "accounts_unavailable",
        );
      }
      const malformed = await gateway({ MCP_URL: mcp.server.url });
      malformed.accounts.respond = (_req, res) =>
        void res
          .writeHead(200, { "content-type": "application/json" })
          .end('{"token":""}');
      assert.equal((await post(malformed, "/mcp")).status, 503);
      const unreachable = await gateway({
        MCP_URL: mcp.server.url,
        ACCOUNTS_URL: "http://127.0.0.1:1",
      });
      assert.equal((await post(unreachable, "/mcp")).status, 503);
      assert.equal(mcp.seen.length, 0);
    });

    test("an MCP 401 is a 502 upstream_rejected and drops the cached token", async () => {
      const mcp = await recordingUpstream(
        (_req, res) =>
          void res
            .writeHead(401, { "content-type": "application/json" })
            .end("{}"),
      );
      const gw = await gateway({ MCP_URL: mcp.server.url });
      const first = await post(gw, "/mcp");
      assert.equal(first.status, 502);
      await post(gw, "/mcp");
      assert.equal(exchanges(gw).length, 2);
    });

    test("an internal token is not accepted at the gateway's own routes", async () => {
      const up = await recordingUpstream();
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      const internalKey = await makeKey("internal-key", "EdDSA");
      const replayed = await signInternalToken(internalKey, {
        sub: PHONE_TOKEN_MARKER,
      });
      for (const [method, route] of [
        ["POST", "/v1/responses"],
        ["GET", "/connectors"],
        ["PUT", "/credentials/brave"],
      ] as const) {
        const res = await fetch(gw.url + route, {
          method,
          headers: {
            authorization: `Bearer ${replayed}`,
            "content-type": "application/json",
          },
          body: method === "GET" ? undefined : '{"fields":{}}',
        });
        assert.equal(res.status, 401, `${method} ${route}`);
      }
      assert.equal(up.seen.length, 0);
      assert.equal(gw.accounts.seen.length, 0);
    });
  });

  describe("control routes to accounts", () => {
    const SECRET = "brave-secret-value-0123456789";
    const put = (
      gw: RunningGateway,
      connector = "brave",
      body: unknown = { fields: { apiKey: SECRET } },
    ) =>
      fetch(`${gw.url}/credentials/${connector}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const withBody = (
      gw: { accounts: FakeAccounts },
      status: number,
      body: string | undefined,
      headers: Record<string, string> = { "content-type": "application/json" },
    ) => {
      gw.accounts.respond = (req, res) => {
        void readAll(req).then((received) => {
          gw.accounts.seen.at(-1)!.body = received.toString("utf8");
          res.writeHead(status, headers).end(body);
        });
      };
    };

    test("GET /connectors is forwarded with the phone's token and the service token; the answer comes back", async () => {
      const gw = await gateway();
      withBody(gw, 200, '{"connectors":[]}');
      const res = await fetch(`${gw.url}/connectors`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { connectors: [] });
      assert.equal(res.headers.get("content-type"), "application/json");
      const seen = gw.accounts.seen[0];
      assert.equal(seen?.method, "GET");
      assert.equal(seen?.url, "/connectors");
      assert.equal(seen?.headers.authorization, `Bearer ${token}`);
      assert.equal(seen?.headers[SERVICE_TOKEN_HEADER], "gateway-token-test");
    });

    test("PUT forwards the JSON body and returns accounts' status answer", async () => {
      const gw = await gateway();
      const answer =
        '{"connector":"brave","status":"own","updatedAt":"2026-12-01T00:00:00Z"}';
      withBody(gw, 200, answer);
      const res = await put(gw);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), answer);
      const seen = gw.accounts.seen[0];
      assert.equal(seen?.method, "PUT");
      assert.equal(seen?.url, "/credentials/brave");
      assert.deepEqual(JSON.parse(seen?.body ?? ""), {
        fields: { apiKey: SECRET },
      });
      assert.equal(seen?.headers["content-type"], "application/json");
    });

    test("DELETE is forwarded and a 204 has no body and no content-type", async () => {
      const gw = await gateway();
      withBody(gw, 204, undefined, {});
      const res = await fetch(`${gw.url}/credentials/plex`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 204);
      assert.equal(await res.text(), "");
      assert.equal(res.headers.get("content-type"), null);
      assert.equal(gw.accounts.seen[0]?.url, "/credentials/plex");
    });

    test("accounts' client errors keep their status and reason; its other headers stay behind", async () => {
      const gw = await gateway();
      withBody(
        gw,
        400,
        '{"error":{"message":"Field apiKey is required","code":400,"reason":"invalid_fields"}}',
        {
          "content-type": "application/json",
          "set-cookie": "leak=1",
          "x-internal": "yes",
        },
      );
      const res = await put(gw, "brave", { fields: {} });
      assert.equal(res.status, 400);
      assert.equal(
        ((await res.json()) as { error: { reason: string } }).error.reason,
        "invalid_fields",
      );
      assert.equal(res.headers.get("set-cookie"), null);
      assert.equal(res.headers.get("x-internal"), null);
    });

    test("accounts 5xx, 401, 403 and an unreachable accounts are 503 accounts_unavailable", async () => {
      for (const status of [500, 502, 401, 403]) {
        const gw = await gateway();
        withBody(gw, status, "{}");
        const res = await fetch(`${gw.url}/connectors`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(res.status, 503, `accounts ${status}`);
        assert.equal(
          ((await res.json()) as { error: { reason: string } }).error.reason,
          "accounts_unavailable",
        );
      }
      const down = await gateway({ ACCOUNTS_URL: "http://127.0.0.1:1" });
      const res = await fetch(`${down.url}/connectors`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 503);
    });

    describe("grants", () => {
      const GRANT_ID = "6f1c2d3e-0b9e-4a71-8d11-123456789abc";
      const postGrant = (gw: RunningGateway, body: unknown) =>
        fetch(`${gw.url}/grants`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: typeof body === "string" ? body : JSON.stringify(body),
        });
      const deleteGrant = (gw: RunningGateway) =>
        fetch(`${gw.url}/grants/${GRANT_ID}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        });

      test("GET /grants is forwarded with both tokens", async () => {
        const gw = await gateway();
        withBody(gw, 200, '{"grants":[],"principals":[]}');
        const res = await fetch(`${gw.url}/grants`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { grants: [], principals: [] });
        const seen = gw.accounts.seen[0];
        assert.equal(seen?.method, "GET");
        assert.equal(seen?.url, "/grants");
        assert.equal(seen?.headers.authorization, `Bearer ${token}`);
        assert.equal(seen?.headers[SERVICE_TOKEN_HEADER], "gateway-token-test");
      });

      test("POST /grants forwards the body and relays a 201", async () => {
        const gw = await gateway();
        const answer = '{"id":"g1","connector":"brave","grantee":"everyone"}';
        withBody(gw, 201, answer);
        const res = await postGrant(gw, {
          connector: "brave",
          grantee: "everyone",
        });
        assert.equal(res.status, 201);
        assert.equal(await res.text(), answer);
        const seen = gw.accounts.seen[0];
        assert.equal(seen?.method, "POST");
        assert.equal(seen?.url, "/grants");
        assert.deepEqual(JSON.parse(seen?.body ?? ""), {
          connector: "brave",
          grantee: "everyone",
        });
      });

      test("DELETE /grants/{grantId} is forwarded and a 204 has no body", async () => {
        const gw = await gateway();
        withBody(gw, 204, undefined, {});
        const res = await deleteGrant(gw);
        assert.equal(res.status, 204);
        assert.equal(await res.text(), "");
        assert.equal(gw.accounts.seen[0]?.url, `/grants/${GRANT_ID}`);
      });

      test("accounts' grant errors keep their status and reason", async () => {
        const gw = await gateway();
        withBody(
          gw,
          409,
          '{"error":{"message":"Already granted","code":409,"reason":"grant_exists"}}',
        );
        const res = await postGrant(gw, { connector: "brave", grantee: "x" });
        assert.equal(res.status, 409);
        assert.equal(
          ((await res.json()) as { error: { reason: string } }).error.reason,
          "grant_exists",
        );
      });

      test("a POST body that isn't a JSON object is a 400 and never reaches accounts", async () => {
        const gw = await gateway();
        for (const body of ["not json", "[1]"])
          assert.equal((await postGrant(gw, body)).status, 400);
        assert.equal(gw.accounts.seen.length, 0);
      });

      test("POST and DELETE share the write limiter; GET does not", async () => {
        const gw = await gateway({
          RATE_LIMIT_WRITE_BURST: "2",
          RATE_LIMIT_WRITE_PER_MINUTE: "1",
        });
        withBody(gw, 204, undefined, {});
        const grant = { connector: "brave", grantee: "everyone" };
        assert.equal((await postGrant(gw, grant)).status, 204);
        assert.equal((await deleteGrant(gw)).status, 204);
        const limited = await postGrant(gw, grant);
        assert.equal(limited.status, 429);
        assert.ok(Number(limited.headers.get("retry-after")) > 0);
        assert.equal((await deleteGrant(gw)).status, 429);
        const reads = await fetch(`${gw.url}/grants`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(reads.status, 204, "reads are not write-limited");
        assert.equal(gw.accounts.seen.length, 3, "limited writes stay home");
      });

      test("grant routes need a valid token", async () => {
        const gw = await gateway();
        for (const [method, route] of [
          ["GET", "/grants"],
          ["POST", "/grants"],
          ["DELETE", `/grants/${GRANT_ID}`],
        ] as const) {
          const res = await fetch(gw.url + route, { method });
          assert.equal(res.status, 401, `${method} ${route}`);
        }
        assert.equal(gw.accounts.seen.length, 0);
      });
    });

    test("a PUT body that isn't a JSON object is a 400 and never reaches accounts", async () => {
      const gw = await gateway();
      for (const body of ["not json", "[1]"]) {
        const res = await put(gw, "brave", body);
        assert.equal(res.status, 400);
      }
      assert.equal(gw.accounts.seen.length, 0);
    });

    test("control routes need a valid token", async () => {
      const gw = await gateway();
      const res = await fetch(`${gw.url}/connectors`);
      assert.equal(res.status, 401);
      assert.equal(gw.accounts.seen.length, 0);
    });

    test("credential values never reach the logs, even for a subject whose bodies are logged", async () => {
      const gw = await gateway({ LOG_BODY_RETENTION: "1h" });
      withBody(gw, 200, '{"connector":"brave","status":"own","updatedAt":"x"}');
      assert.equal((await put(gw)).status, 200);
      await waitFor(() => gw.output().includes('"path":"/credentials/brave"'));
      assert.ok(!gw.output().includes(SECRET));
      const files = (await readdir(gw.logDir)).filter((n) =>
        n.startsWith("bodies-"),
      );
      for (const file of files)
        assert.ok(
          !(await readFile(path.join(gw.logDir, file), "utf8")).includes(
            SECRET,
          ),
        );
    });

    test("PUT and DELETE take the write limiter on top of the standard one; GET does not", async () => {
      const gw = await gateway({
        RATE_LIMIT_WRITE_BURST: "2",
        RATE_LIMIT_WRITE_PER_MINUTE: "1",
      });
      withBody(gw, 200, "{}");
      assert.equal((await put(gw)).status, 200);
      const del = () =>
        fetch(`${gw.url}/credentials/brave`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        });
      assert.equal((await del()).status, 200);
      const limited = await put(gw);
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get("retry-after")) > 0);
      assert.equal((await del()).status, 429);
      const reads = await fetch(`${gw.url}/connectors`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(reads.status, 200, "reads are not write-limited");
      const before = gw.accounts.seen.length;
      await put(gw);
      assert.equal(
        gw.accounts.seen.length,
        before,
        "a limited write never reaches accounts",
      );

      const otherUser = await signToken(key, { sub: "someone-else" });
      const other = await fetch(`${gw.url}/credentials/brave`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${otherUser}`,
          "content-type": "application/json",
        },
        body: '{"fields":{}}',
      });
      assert.equal(
        other.status,
        200,
        "another subject has its own write bucket",
      );
    });
  });

  describe("upstream response", () => {
    test("only content-type comes back from upstream", async () => {
      const up = await recordingUpstream((_req, res) => {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "set-cookie": "leak=1",
          "x-bifrost-provider": "provider-account-id",
          server: "upstream-server",
          "x-request-id": "upstream-request",
        });
        res.end('data: {"type":"response.completed"}\n\n');
      });
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      const res = await post(gw, "/v1/responses");
      assert.equal(res.headers.get("content-type"), "text/event-stream");
      for (const name of [
        "set-cookie",
        "x-bifrost-provider",
        "server",
        "x-request-id",
      ])
        assert.equal(res.headers.get(name), null, name);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("x-accel-buffering"), "no");
    });

    test("upstream status and body pass through; a missing content-type defaults to JSON", async () => {
      const up = await recordingUpstream((_req, res) => {
        res.statusCode = 429;
        res.end('{"error":"slow down"}');
      });
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      const res = await post(gw, "/v1/responses");
      assert.equal(res.status, 429);
      assert.equal(res.headers.get("content-type"), "application/json");
      assert.equal(
        res.headers.get("x-accel-buffering"),
        null,
        "only event streams get the proxy-buffering hint",
      );
      assert.equal(await res.text(), '{"error":"slow down"}');
    });

    test("upstream 401 and 403 become 502, so the phone does not take them for its own token failing", async () => {
      for (const status of [401, 403]) {
        const up = await recordingUpstream(
          (_req, res) =>
            void res
              .writeHead(status)
              .end(`bad key sk-ant-secret-123 token eyJhbGci.eyJzdWIi.c2ln`),
        );
        const gw = await gateway({ UPSTREAM_URL: up.server.url });
        const res = await post(gw, "/v1/responses");
        assert.equal(res.status, 502, `upstream ${status}`);
        assert.ok(
          !(await res.text()).includes("sk-ant"),
          "upstream body is not passed on",
        );
        assert.ok(
          !gw.output().includes("sk-ant-secret-123"),
          "keys echoed by upstream are redacted in the log",
        );
        assert.match(gw.output(), /sk-<redacted>/);
        assert.ok(
          !gw.output().includes("eyJhbGci"),
          "tokens echoed by upstream are redacted in the log",
        );
        assert.match(gw.output(), /<jwt-redacted>/);
      }
    });

    test("an unreachable upstream gives 502 upstream_unavailable", async () => {
      const gw = await gateway({ UPSTREAM_URL: "http://127.0.0.1:1" });
      const res = await post(gw, "/v1/responses");
      assert.equal(res.status, 502);
      assert.equal(
        ((await res.json()) as { error: { reason: string } }).error.reason,
        "upstream_unavailable",
      );
    });

    test("streams chunks through as they arrive, without buffering", async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let upstreamEnded = false;
      const up = await recordingUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        void held.then(() => {
          res.end("data: last\n\n");
          upstreamEnded = true;
        });
      });
      const gw = await gateway({ UPSTREAM_URL: up.server.url });

      const res = await post(gw, "/v1/responses", { stream: true });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const first = await reader.read();
      assert.equal(new TextDecoder().decode(first.value), "data: first\n\n");
      assert.equal(
        upstreamEnded,
        false,
        "the first chunk arrived while upstream was still open",
      );

      release();
      let rest = "";
      for (let r = await reader.read(); !r.done; r = await reader.read())
        rest += new TextDecoder().decode(r.value);
      assert.equal(rest, "data: last\n\n");
    });

    test("a client that hangs up cancels the upstream request", async () => {
      let upstreamClosed = false;
      const up = await recordingUpstream((req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: first\n\n");
        res.on("close", () => (upstreamClosed = true));
        req.on("close", () => (upstreamClosed = true));
      });
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      const res = await post(gw, "/v1/responses", { stream: true });
      const reader = res.body!.getReader();
      await reader.read();
      await reader.cancel();
      await waitFor(() => upstreamClosed);
      await waitFor(() => gw.output().includes('"status":499'));
    });
  });

  describe("logging", () => {
    const sseBody = [
      'data: {"type":"response.output_text.delta","delta":"Hel"}',
      'data: {"type":"response.output_text.delta","delta":"lo"}',
      'data: {"type":"response.completed","response":{"usage":{"total_tokens":7}}}',
      "",
    ].join("\n\n");
    const sseUpstream = () =>
      recordingUpstream(
        (_req, res) =>
          void res
            .writeHead(200, { "content-type": "text/event-stream" })
            .end(sseBody),
      );

    async function bodyRecords(
      dir: string,
    ): Promise<Array<Record<string, unknown>>> {
      const names = (await readdir(dir)).filter((n) => n.startsWith("bodies-"));
      const records: Array<Record<string, unknown>> = [];
      for (const name of names) {
        const text = await readFile(path.join(dir, name), "utf8");
        // A line may still be mid-write; only complete lines count.
        for (const line of text.split("\n")) {
          try {
            records.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // incomplete or empty
          }
        }
      }
      return records;
    }

    test("bearer tokens and the virtual key never appear in stdout or body logs", async () => {
      const up = await sseUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        LOG_BODY_RETENTION: "1h",
      });
      await post(gw, "/v1/responses", { input: "hi" });
      await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { authorization: "Bearer not-a-valid-token-xyz" },
        body: "{}",
      });
      await waitFor(() => gw.output().includes('"status":401'));
      await waitFor(async () => (await bodyRecords(gw.logDir)).length > 0);

      const everything =
        gw.output() + JSON.stringify(await bodyRecords(gw.logDir));
      for (const secret of [
        token,
        token.split(".")[1]!,
        "not-a-valid-token-xyz",
        VIRTUAL_KEY,
        "authorization",
      ]) {
        assert.ok(
          !everything.toLowerCase().includes(secret.toLowerCase()),
          `log contains ${secret.slice(0, 12)}…`,
        );
      }
      assert.match(gw.output(), /"event":"request"/);
    });

    test("with retention enabled, a body record holds the request and the assembled response", async () => {
      const up = await sseUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        LOG_BODY_RETENTION: "1h",
      });
      await (await post(gw, "/v1/responses", { input: "hi" })).text();
      await waitFor(async () => (await bodyRecords(gw.logDir)).length > 0);

      const [record] = await bodyRecords(gw.logDir);
      assert.ok(record);
      assert.deepEqual(record.request, { input: "hi" });
      assert.equal(record.status, 200);
      assert.equal(record.subject, PHONE_TOKEN_MARKER);
      assert.equal(record.debug, false);
      const response = record.response as Record<string, unknown>;
      assert.equal(response.text, "Hello");
      assert.deepEqual(response.usage, { total_tokens: 7 });
      assert.equal(
        response.raw,
        undefined,
        "raw events are only kept in debug mode",
      );
    });

    test("bodies are logged only for subjects in LOG_BODY_SUBJECTS, debug mode included", async () => {
      const up = await sseUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        LOG_BODY_RETENTION: "1h",
        LOG_BODY_SUBJECTS: "someone-else",
        DEBUG_DURATION: "1h",
      });
      gw.signal("SIGUSR2");
      await waitFor(() => gw.output().includes('"event":"debug_on"'));
      await (await post(gw, "/v1/responses")).text();
      await waitFor(() => gw.output().includes('"event":"request"'));
      assert.deepEqual(await bodyRecords(gw.logDir), []);

      const listed = await signToken(key, { sub: "someone-else" });
      await (
        await post(
          gw,
          "/v1/responses",
          { input: "hi" },
          { authorization: `Bearer ${listed}` },
        )
      ).text();
      await waitFor(async () => (await bodyRecords(gw.logDir)).length > 0);
      assert.equal((await bodyRecords(gw.logDir))[0]?.subject, "someone-else");
    });

    test("with LOG_BODY_SUBJECTS unset, no bodies are logged", async () => {
      const up = await sseUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        LOG_BODY_RETENTION: "1h",
        LOG_BODY_SUBJECTS: "",
      });
      await (await post(gw, "/v1/responses")).text();
      await waitFor(() => gw.output().includes('"event":"request"'));
      assert.deepEqual(await bodyRecords(gw.logDir), []);
    });

    test("with retention 0, no bodies are written", async () => {
      const up = await sseUpstream();
      const gw = await gateway({ UPSTREAM_URL: up.server.url });
      await (await post(gw, "/v1/responses")).text();
      await waitFor(() => gw.output().includes('"event":"request"'));
      assert.deepEqual(
        (await readdir(gw.logDir)).filter((n) => n.startsWith("bodies-")),
        [],
      );
    });

    test("SIGUSR2 turns debug on: bodies are logged with raw events, and a second signal turns it off", async () => {
      const up = await sseUpstream();
      const gw = await gateway({
        UPSTREAM_URL: up.server.url,
        DEBUG_DURATION: "1h",
      });
      gw.signal("SIGUSR2");
      await waitFor(() => gw.output().includes('"event":"debug_on"'));
      await (await post(gw, "/v1/responses")).text();
      await waitFor(async () => (await bodyRecords(gw.logDir)).length > 0);
      const [record] = await bodyRecords(gw.logDir);
      assert.equal(record?.debug, true);
      const response = record?.response as Record<string, unknown> | undefined;
      assert.match(String(response?.raw), /response\.output_text\.delta/);

      gw.signal("SIGUSR2");
      await waitFor(() => gw.output().includes('"event":"debug_off"'));
      assert.match(gw.output(), /"reason":"toggled"/);
    });

    test("startup removes body logs older than the retention and keeps newer and unrelated files", async () => {
      const dir = await mkdtemp(path.join(tmp, "prune-"));
      await mkdir(dir, { recursive: true });
      const old = path.join(dir, "bodies-2020-01-01T00.jsonl");
      const fresh = path.join(dir, "bodies-2099-01-01T00.jsonl");
      const unrelated = path.join(dir, "notes.txt");
      for (const f of [old, fresh, unrelated]) await writeFile(f, "{}\n");
      const longAgo = new Date(Date.now() - 3 * 3_600_000);
      for (const f of [old, unrelated]) await utimes(f, longAgo, longAgo);

      await gateway({ LOG_DIR: dir, LOG_BODY_RETENTION: "1h" });
      assert.deepEqual((await readdir(dir)).sort(), [
        "bodies-2099-01-01T00.jsonl",
        "notes.txt",
      ]);
    });
  });

  describe("OAuth connect routes", () => {
    const answerWith = (
      gw: { accounts: FakeAccounts },
      status: number,
      body: string,
    ) => {
      gw.accounts.respond = (_req, res) =>
        void res
          .writeHead(status, { "content-type": "application/json" })
          .end(body);
    };
    const finish = (
      gw: RunningGateway,
      body: unknown,
      headers: Record<string, string> = { authorization: `Bearer ${token}` },
    ) =>
      fetch(`${gw.url}/connect/constellation/finish`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    test("POST /connect/{connector}/start is forwarded with both tokens and no body, and the URL comes back", async () => {
      const gw = await gateway();
      gw.accounts.respond = (_req, res) =>
        void res
          .writeHead(200, { "content-type": "application/json" })
          .end('{"authorizationUrl":"https://as.example.invalid/authorize"}');
      const res = await fetch(`${gw.url}/connect/constellation/start`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        authorizationUrl: "https://as.example.invalid/authorize",
      });
      const seen = gw.accounts.seen.at(-1);
      assert.equal(seen?.method, "POST");
      assert.equal(seen?.url, "/connect/constellation/start");
      assert.equal(seen?.headers.authorization, `Bearer ${token}`);
      assert.equal(seen?.headers[SERVICE_TOKEN_HEADER], "gateway-token-test");
    });

    test("start needs a token, takes the write limiter, and keeps accounts' client errors", async () => {
      const gw = await gateway({
        RATE_LIMIT_WRITE_BURST: "1",
        RATE_LIMIT_WRITE_PER_MINUTE: "1",
      });
      const start = (headers: Record<string, string>) =>
        fetch(`${gw.url}/connect/constellation/start`, {
          method: "POST",
          headers,
        });
      assert.equal((await start({})).status, 401);
      assert.equal(gw.accounts.seen.length, 0);

      // A 4xx from accounts keeps its status and reason.
      answerWith(
        gw,
        409,
        '{"error":{"message":"x","code":409,"reason":"connector_unavailable"}}',
      );
      const auth = { authorization: `Bearer ${token}` };
      const first = await start(auth);
      assert.equal(first.status, 409);
      assert.equal(
        ((await first.json()) as { error: { reason: string } }).error.reason,
        "connector_unavailable",
      );
      assert.equal((await start(auth)).status, 429);
    });

    test("POST /connect/{connector}/finish forwards the JSON body with both tokens, and accounts' answer comes back", async () => {
      const gw = await gateway();
      const bodies: unknown[] = [];
      gw.accounts.respond = (req, res) =>
        void readAll(req).then((b) => {
          bodies.push(JSON.parse(b.toString("utf8")));
          res
            .writeHead(200, { "content-type": "application/json" })
            .end('{"status":"ok"}');
        });
      const res = await finish(gw, {
        state: "s1",
        code: "c1",
        iss: "https://as.example.invalid",
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: "ok" });
      assert.deepEqual(bodies, [
        { state: "s1", code: "c1", iss: "https://as.example.invalid" },
      ]);
      const seen = gw.accounts.seen.at(-1);
      assert.equal(seen?.method, "POST");
      assert.equal(seen?.url, "/connect/constellation/finish");
      assert.equal(seen?.headers.authorization, `Bearer ${token}`);
      assert.equal(seen?.headers[SERVICE_TOKEN_HEADER], "gateway-token-test");
    });

    test("finish needs a token, takes the write limiter, and keeps accounts' error reasons", async () => {
      const gw = await gateway({
        RATE_LIMIT_WRITE_BURST: "1",
        RATE_LIMIT_WRITE_PER_MINUTE: "1",
      });
      assert.equal((await finish(gw, { state: "s" }, {})).status, 401);
      assert.equal(gw.accounts.seen.length, 0);

      answerWith(
        gw,
        400,
        '{"error":{"message":"x","code":400,"reason":"invalid_state"}}',
      );
      const first = await finish(gw, { state: "s", code: "c" });
      assert.equal(first.status, 400);
      assert.equal(
        ((await first.json()) as { error: { reason: string } }).error.reason,
        "invalid_state",
      );
      assert.equal((await finish(gw, { state: "s", code: "c" })).status, 429);
    });

    test("the old public callback is gone: GET /connect/callback is a 404 and never reaches accounts", async () => {
      const gw = await gateway();
      const res = await fetch(`${gw.url}/connect/callback?state=s&code=c`, {
        redirect: "manual",
      });
      assert.equal(res.status, 404);
      assert.equal(gw.accounts.seen.length, 0);
    });

    test("codes and states stay out of the log", async () => {
      const gw = await gateway();
      answerWith(gw, 200, '{"status":"ok"}');
      await finish(gw, { state: "state-secret-1", code: "code-secret-1" });
      await waitFor(() => gw.output().includes('"request"'));
      assert.ok(!gw.output().includes("state-secret-1"));
      assert.ok(!gw.output().includes("code-secret-1"));
    });

    test("GET /oauth/client-metadata.json is public, built from the public base URL, and cacheable", async () => {
      const gw = await gateway({
        PUBLIC_BASE_URL: "https://samu.example.invalid/",
      });
      const res = await fetch(`${gw.url}/oauth/client-metadata.json`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/json");
      assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
      assert.equal(
        ((await res.json()) as { client_id: string }).client_id,
        clientMetadataUrl("https://samu.example.invalid"),
      );
      assert.equal(gw.accounts.seen.length, 0);
    });
  });
});
