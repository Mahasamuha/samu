import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { HttpError } from "@samu/server-kit";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CapabilityCatalog } from "../src/capabilities.js";
import type { Config } from "../src/config.js";
import { apiKeyFields } from "../src/credentials.js";
import {
  connectorsFor,
  createHandlers,
  type Principal,
} from "../src/server.js";
import { silenceLogs } from "@samu/server-kit/testing";
import {
  ALL_KEYS,
  fakeCredentials,
  stubFetch,
  testConfig,
  type FakeCredentials,
} from "./helpers.js";

const catalog: CapabilityCatalog = {
  capabilities: [
    {
      id: "search",
      title: "Search",
      description: "Web",
      load: "lazy",
      tools: [{ name: "web_search", where: "remote" }],
    },
    {
      id: "weather",
      title: "Weather",
      description: "Weather",
      load: "lazy",
      tools: [
        { name: "get_weather", where: "hybrid" },
        { name: "get_weather_local", where: "local", required: false },
      ],
    },
    {
      id: "music",
      title: "Music",
      description: "Music",
      load: "lazy",
      tools: [{ name: "music_find", where: "remote" }],
    },
  ],
  skills: [
    {
      name: "weather-skill",
      description: "d",
      capabilities: ["weather"],
      instructions: "Be brief.",
    },
  ],
};

beforeEach(() => silenceLogs());

const principal: Principal = {
  subject: "user-1",
  authorization: "Bearer internal",
};

async function connect(
  credentials: FakeCredentials = ALL_KEYS,
  config: Config = testConfig(),
): Promise<Client> {
  const server = await createHandlers(config, catalog, {
    verifier: { verify: () => Promise.resolve({ subject: "user-1" }) },
    credentials: fakeCredentials(credentials),
  }).buildServer(principal);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test-client", version: "0" });
  await client.connect(clientSide);
  return client;
}

const toolNames = async (credentials: FakeCredentials) =>
  (await (await connect(credentials)).listTools()).tools
    .map((t) => t.name)
    .sort();
/** The parts of the capability index these tests read. */
interface IndexShape {
  version: number;
  capabilities: { id: string }[];
  tools: { name: string }[];
  skills: { name: string }[];
}

const textOf = (r: { contents: object[] }) =>
  (r.contents[0] as { text: string }).text;
const firstText = (r: Awaited<ReturnType<Client["callTool"]>>) =>
  (r.content as { text: string }[])[0]!.text;

test("tools are registered only for connectors the caller has a credential for", async () => {
  assert.deepEqual(await toolNames({}), []);
  assert.deepEqual(await toolNames({ brave: ALL_KEYS.brave! }), ["web_search"]);
  assert.deepEqual(
    await toolNames({ pirate_weather: ALL_KEYS.pirate_weather! }),
    ["get_weather"],
  );
  assert.deepEqual(await toolNames(ALL_KEYS), [
    "get_weather",
    "music_find",
    "web_search",
  ]);
});

test("music_find needs both the Plex URL and token", async () => {
  assert.ok(
    !(
      await toolNames({ plex: { fields: { url: "https://127.0.0.1:32400" } } })
    ).includes("music_find"),
  );
  assert.ok(
    !(await toolNames({ plex: { fields: { token: "t" } } })).includes(
      "music_find",
    ),
  );
  assert.ok((await toolNames({ plex: ALL_KEYS.plex! })).includes("music_find"));
});

test("tool annotations: remote reads are read-only, all three are open-world", async () => {
  const client = await connect();
  const byName = new Map(
    (await client.listTools()).tools.map((t) => [t.name, t.annotations]),
  );
  assert.deepEqual(byName.get("web_search"), {
    readOnlyHint: true,
    openWorldHint: true,
  });
  assert.deepEqual(byName.get("get_weather"), {
    readOnlyHint: true,
    openWorldHint: true,
  });
  // Titles come from the person's server, but the phone treats them as outside content.
  assert.deepEqual(byName.get("music_find"), {
    readOnlyHint: true,
    openWorldHint: true,
  });
});

test("web_search runs through the tool and returns JSON results", async () => {
  stubFetch(() => ({
    grounding: {
      generic: [
        { url: "https://a.example.invalid", title: "A", snippets: ["hello"] },
      ],
    },
  }));
  const result = await (
    await connect()
  ).callTool({ name: "web_search", arguments: { query: "hi" } });
  assert.deepEqual(JSON.parse(firstText(result)), {
    results: [{ title: "A", url: "https://a.example.invalid", text: "hello" }],
  });
});

test("a failing upstream is an isError tool result", async () => {
  stubFetch(() => new Response("", { status: 500 }));
  const result = await (
    await connect()
  ).callTool({ name: "web_search", arguments: { query: "hi" } });
  assert.equal(result.isError, true);
  assert.match(firstText(result), /Search service returned 500/);
});

test("capability://index lists only capabilities whose tools this config registered", async () => {
  const client = await connect({
    brave: ALL_KEYS.brave!,
    pirate_weather: ALL_KEYS.pirate_weather!,
  });
  const resources = (await client.listResources()).resources;
  assert.ok(resources.some((r) => r.uri === "capability://index"));
  const read = await client.readResource({ uri: "capability://index" });
  const content = read.contents[0] as { text: string; mimeType?: string };
  assert.equal(content.mimeType, "application/json");
  const index = JSON.parse(content.text) as IndexShape;
  assert.equal(index.version, 1);
  assert.deepEqual(
    index.capabilities.map((c) => c.id),
    ["search", "weather"],
  );
  assert.deepEqual(
    index.tools.map((t) => t.name),
    ["get_weather", "web_search"],
  );
  assert.deepEqual(
    index.skills.map((s) => s.name),
    ["weather-skill"],
  );
});

test("without the weather key the weather capability and its skill leave the index", async () => {
  const client = await connect({ brave: ALL_KEYS.brave! });
  const index = JSON.parse(
    textOf(await client.readResource({ uri: "capability://index" })),
  ) as IndexShape;
  assert.deepEqual(
    index.capabilities.map((c) => c.id),
    ["search"],
  );
  assert.deepEqual(index.skills, []);
});

// HTTP

const INTERNAL_AUTH = "Bearer internal-token";
const credentials = fakeCredentials({
  brave: ALL_KEYS.brave!,
  pirate_weather: ALL_KEYS.pirate_weather!,
});
let http: Server;
let base = "";
const maxBodyBytes = 2048;

before(async () => {
  const { handle } = createHandlers(testConfig({ maxBodyBytes }), catalog, {
    verifier: {
      verify: (authorization) => {
        if (authorization !== INTERNAL_AUTH)
          throw new HttpError(401, "Invalid token");
        return Promise.resolve({ subject: "user-1" });
      },
    },
    credentials,
  });
  http = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => http.close(() => resolve())));

// The real fetch, so a test that stubs the global one for the tool's upstream call can still reach this server.
const realFetch = globalThis.fetch;
const rpc = (body: string, headers: Record<string, string> = {}) =>
  realFetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: INTERNAL_AUTH,
      ...headers,
    },
    body,
  });

test("GET /healthz reports ok and the version", async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok", version: "test" });
});

test("other routes and methods are 404", async () => {
  assert.equal(
    (await fetch(`${base}/v1/responses`, { method: "POST", body: "{}" }))
      .status,
    404,
  );
  const notFound = await fetch(`${base}/mcp`);
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), {
    error: { message: "Not found", code: 404, reason: "not_found" },
  });
  assert.equal(
    (await fetch(`${base}/healthz`, { method: "POST" })).status,
    404,
  );
});

test("POST /mcp answers with a plain JSON body, not an event stream", async () => {
  const res = await rpc(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  const json = (await res.json()) as {
    id: number;
    result: { tools: { name: string }[] };
  };
  assert.equal(json.id, 1);
  assert.deepEqual(json.result.tools.map((t) => t.name).sort(), [
    "get_weather",
    "web_search",
  ]);
});

test("requests are stateless: no session id, and a second request needs no initialize", async () => {
  const first = await rpc(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  );
  assert.equal(first.headers.get("mcp-session-id"), null);
  const second = await rpc(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  );
  assert.equal(second.status, 200);
});

test("malformed JSON is a 400 parse error", async () => {
  const res = await rpc("{nope");
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), {
    jsonrpc: "2.0",
    error: { code: -32700, message: "Parse error" },
    id: null,
  });
});

test("a body over the size limit is rejected", async () => {
  const big = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: { pad: "x".repeat(maxBodyBytes) },
  });
  const res = await rpc(big);
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), {
    error: {
      message: "Request body too large",
      code: 413,
      reason: "payload_too_large",
    },
  });
});

test("a missing, malformed or rejected internal token is a 401 and nothing is resolved", async () => {
  credentials.requests.length = 0;
  for (const authorization of [undefined, "Bearer wrong", "Basic abc"]) {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    assert.equal(
      ((await res.json()) as { error: { reason: string } }).error.reason,
      "unauthorized",
    );
  }
  assert.deepEqual(credentials.requests, []);
});

test("the caller's token is checked before the body is read", async () => {
  const res = await fetch(`${base}/mcp`, { method: "POST", body: "{nope" });
  assert.equal(res.status, 401);
});

test("tools/list and resources/read resolve every connector, passing the caller's token on", async () => {
  credentials.requests.length = 0;
  await rpc(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  await rpc(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri: "capability://index" },
    }),
  );
  assert.deepEqual(credentials.requests, [
    { authorization: INTERNAL_AUTH, connectors: undefined },
    { authorization: INTERNAL_AUTH, connectors: undefined },
  ]);
});

test("initialize, ping and notifications resolve nothing", async () => {
  credentials.requests.length = 0;
  const init = await rpc(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    }),
  );
  assert.equal(init.status, 200);
  assert.ok(
    ((await init.json()) as { result?: { capabilities?: { tools?: object } } })
      .result?.capabilities?.tools,
  );
  const ping = await rpc(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
  );
  assert.equal(ping.status, 200);
  const note = await rpc(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  );
  assert.equal(note.status, 202);
  assert.deepEqual(credentials.requests, []);
});

test("a tools/call resolves only the called tool's connector and runs with that key", async () => {
  const calls = stubFetch(() => ({ grounding: { generic: [] } }));
  credentials.requests.length = 0;
  const res = await rpc(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "web_search", arguments: { query: "hi" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(credentials.requests, [
    { authorization: INTERNAL_AUTH, connectors: ["brave"] },
  ]);
  assert.equal(
    calls[0]?.headers["x-subscription-token"],
    apiKeyFields(ALL_KEYS.brave)?.apiKey,
  );
});

test("a tools/call for a tool the caller has no credential for is a tool error, not a result", async () => {
  credentials.requests.length = 0;
  const res = await rpc(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "music_find", arguments: { kind: "album", name: "x" } },
    }),
  );
  const json = (await res.json()) as {
    result?: { isError?: boolean };
    error?: unknown;
  };
  assert.ok(json.result?.isError === true || json.error !== undefined);
  assert.deepEqual(credentials.requests, [
    { authorization: INTERNAL_AUTH, connectors: ["plex"] },
  ]);
});

test("an unknown tool resolves nothing at all", async () => {
  credentials.requests.length = 0;
  await rpc(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    }),
  );
  assert.deepEqual(credentials.requests, []);
});

test("accounts failing is a 503 accounts_unavailable, not an empty tool list", async () => {
  const { handle } = createHandlers(testConfig(), catalog, {
    verifier: { verify: () => Promise.resolve({ subject: "user-1" }) },
    credentials: {
      resolve: () =>
        Promise.reject(new HttpError(503, "down", {}, "accounts_unavailable")),
      markNeedsReconnect: () => Promise.resolve("active" as const),
    },
  });
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const res = await fetch(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      {
        method: "POST",
        headers: { authorization: INTERNAL_AUTH },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
    );
    assert.equal(res.status, 503);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("connectorsFor picks the connector of a tools/call and nothing for an unknown tool", () => {
  assert.equal(connectorsFor({ method: "tools/list" }), undefined);
  assert.equal(
    connectorsFor({ method: "resources/read", params: { uri: "x" } }),
    undefined,
  );
  for (const method of ["initialize", "ping", "notifications/initialized"])
    assert.deepEqual(connectorsFor({ method }), []);
  assert.equal(connectorsFor([{ method: "tools/call" }]), undefined);
  assert.deepEqual(
    connectorsFor({ method: "tools/call", params: { name: "get_weather" } }),
    ["pirate_weather"],
  );
  assert.deepEqual(
    connectorsFor({ method: "tools/call", params: { name: "toString" } }),
    [],
  );
});

test("a caller with no credentials gets an empty tool list and an empty index, not an error", async () => {
  const client = await connect({});
  assert.deepEqual((await client.listTools()).tools, []);
  const index = JSON.parse(
    textOf(await client.readResource({ uri: "capability://index" })),
  ) as IndexShape;
  assert.deepEqual(index.capabilities, []);
  assert.deepEqual(index.tools, []);
  assert.deepEqual(index.skills, []);
});

test("a second caller without a key does not see tools another caller's key unlocks", async () => {
  const owner = await connect({ brave: ALL_KEYS.brave! });
  const other = await connect({});
  assert.deepEqual(
    (await owner.listTools()).tools.map((t) => t.name),
    ["web_search"],
  );
  assert.deepEqual((await other.listTools()).tools, []);
});
