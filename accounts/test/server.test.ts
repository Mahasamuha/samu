import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { HttpError, SERVICE_TOKEN_HEADER } from "@samu/server-kit";
import { listen, type LocalServer } from "@samu/server-kit/testing";
import { CALLER_ROUTES } from "../src/auth.js";
import { BifrostError } from "../src/bifrost.js";
import { finishError } from "../src/connect.js";
import type { Principal } from "../src/principals.js";
import {
  createHandler,
  findRoute,
  ROUTES,
  type Deps,
  type Route,
} from "../src/server.js";

const GATEWAY = "g".repeat(40);
const MCP = "m".repeat(40);
const SUMMARIZER = "s".repeat(40);
const VALID = "Bearer valid-user-token";
const INTERNAL = "Bearer valid-internal-token";
const GRANT_ID = "6f1c2d3e-0b9e-4a71-8d11-123456789abc";

function principal(subject: string): Principal {
  return {
    id: `id-of-${subject}`,
    subject,
    displayName: null,
    profileCheckedAt: null,
    createdAt: new Date(),
    lastSeenAt: new Date(),
  };
}

const CALLERS_OF: Record<string, string[]> = {
  "GET /internal/summarizer/virtual-key": ["summarizer"],
  "GET /internal/signing-keys": ["mcp", "summarizer"],
};

describe("server", () => {
  let dbUp = false;
  let local: LocalServer;
  let lookup: (principalId: string) => Promise<string>;
  const refreshed: string[] = [];
  const upserted: string[] = [];
  const calls: string[] = [];

  const request = (
    path: string,
    init: {
      method?: string;
      token?: string | null;
      auth?: string | null;
      body?: string;
    } = {},
  ) =>
    fetch(`${local.url}${path}`, {
      method: init.method ?? "GET",
      body: init.body,
      headers: {
        ...(init.token === null
          ? {}
          : { [SERVICE_TOKEN_HEADER]: init.token ?? GATEWAY }),
        ...(init.auth === null ? {} : { authorization: init.auth ?? VALID }),
      },
    });

  const reasonOf = async (res: Response) =>
    ((await res.json()) as { error: { reason: string } }).error.reason;

  let allDeps: Deps;

  before(async () => {
    const deps: Deps = {
      config: {
        version: "1.2.3",
        serviceTokens: { gateway: GATEWAY, mcp: MCP, summarizer: SUMMARIZER },
      },
      dbHealthy: () => Promise.resolve(dbUp),
      verifier: {
        verify: (authorization) => {
          if (authorization === "Bearer idp-down")
            throw new HttpError(
              503,
              "Identity provider unavailable",
              {},
              "identity_provider_unavailable",
            );
          if (authorization !== VALID)
            throw new HttpError(401, "Invalid token");
          return Promise.resolve({ subject: "sub-1" });
        },
      },
      internalVerifier: {
        verify: (authorization) => {
          if (authorization === "Bearer for-unknown-sub")
            return Promise.resolve({ subject: "unknown-sub" });
          if (authorization !== INTERNAL)
            throw new HttpError(401, "Invalid token");
          return Promise.resolve({ subject: "sub-1" });
        },
      },
      principals: {
        upsertBySubject: (subject) => {
          upserted.push(subject);
          return Promise.resolve(principal(subject));
        },
        findBySubject: (subject) =>
          Promise.resolve(
            subject === "unknown-sub" ? undefined : principal(subject),
          ),
      },
      credentials: {
        listConnectors: (id) => {
          calls.push(`list ${id}`);
          return Promise.resolve([]);
        },
        put: (id, connector, body) => {
          calls.push(`put ${id} ${connector} ${JSON.stringify(body)}`);
          return Promise.resolve({
            connector,
            status: "own" as const,
            updatedAt: "2026-12-01T00:00:00.000Z",
          });
        },
        remove: (id, connector) => {
          calls.push(`remove ${id} ${connector}`);
          return Promise.resolve();
        },
        resolve: (id, requested) => {
          calls.push(`resolve ${id} ${JSON.stringify(requested)}`);
          return Promise.resolve({ resolved: {} });
        },
        needsReconnect: (id, connector) => {
          calls.push(`needs-reconnect ${id} ${connector}`);
          return connector === "brave"
            ? Promise.reject(
                new HttpError(404, "No connection", {}, "no_credential"),
              )
            : Promise.resolve({ status: "needs_reconnect" as const });
        },
      },
      connect: {
        start: (id, connector) => {
          calls.push(`connect start ${id} ${connector}`);
          return Promise.resolve({
            authorizationUrl: "https://as.example.invalid/authorize?x=1",
          });
        },
        finish: (id, connector, body) => {
          calls.push(
            `connect finish ${id} ${connector} ${JSON.stringify(body)}`,
          );
          const state = (body as { state?: string }).state;
          return state === "exchange-fails"
            ? Promise.reject(finishError("token_exchange_failed"))
            : Promise.resolve();
        },
      },
      signingKeys: {
        sign: (subject) =>
          Promise.resolve({
            token: `internal-for-${subject}`,
            expiresAt: new Date("2026-12-01T00:01:00Z"),
          }),
        publicKeys: () =>
          Promise.resolve([
            {
              kid: "k1",
              jwk: { kty: "OKP", crv: "Ed25519", x: "abc" },
              notBefore: new Date("2026-12-01T00:00:00Z"),
              expiresAt: new Date("2026-12-10T00:00:00Z"),
            },
          ]),
      },
      profiles: { refreshIfStale: (p) => void refreshed.push(p.id) },
      virtualKeys: { lookup: (id) => lookup(id) },
      grants: {
        list: (id) => {
          calls.push(`grants list ${id}`);
          return Promise.resolve({ grants: [], principals: [] });
        },
        create: (id, body) => {
          calls.push(`grants create ${id} ${JSON.stringify(body)}`);
          return Promise.resolve({
            id: GRANT_ID,
            connector: "brave",
            grantee: "everyone" as const,
            createdAt: "2026-12-01T00:00:00.000Z",
          });
        },
        revoke: (id, grantId) => {
          calls.push(`grants revoke ${id} ${grantId}`);
          return Promise.resolve();
        },
      },
    };
    allDeps = deps;
    local = await listen((req, res) => void createHandler(deps)(req, res));
  });
  after(() => local.close());

  test("healthz answers 200 with the database down, and needs no token", async () => {
    dbUp = false;
    const res = await fetch(`${local.url}/healthz`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      status: "ok",
      version: "1.2.3",
      db: "unavailable",
    });
  });

  test("healthz reports the database once it is up", async () => {
    dbUp = true;
    const res = await fetch(`${local.url}/healthz`);
    assert.deepEqual(await res.json(), {
      status: "ok",
      version: "1.2.3",
      db: "ok",
    });
  });

  test("GET /internal/virtual-key returns the key for the verified principal, upserting them first", async () => {
    lookup = (id) => Promise.resolve(`vk-for-${id}`);
    upserted.length = 0;
    refreshed.length = 0;
    const res = await request("/internal/virtual-key");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), { virtualKey: "vk-for-id-of-sub-1" });
    assert.deepEqual(upserted, ["sub-1"]);
    assert.deepEqual(refreshed, ["id-of-sub-1"]);
  });

  test("no model access is a 403 with the reason", async () => {
    lookup = () =>
      Promise.reject(
        new HttpError(403, "No language model access", {}, "no_model_access"),
      );
    const res = await request("/internal/virtual-key");
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), {
      error: {
        message: "No language model access",
        code: 403,
        reason: "no_model_access",
      },
    });
  });

  test("a bad or missing user token is 401 unauthorized; an unreachable identity provider is 503", async () => {
    lookup = () => Promise.resolve("never");
    for (const auth of ["Bearer nope", null]) {
      const res = await request("/internal/virtual-key", { auth });
      assert.equal(res.status, 401);
      assert.equal(await reasonOf(res), "unauthorized");
    }
    const down = await request("/internal/virtual-key", {
      auth: "Bearer idp-down",
    });
    assert.equal(down.status, 503);
    assert.equal(await reasonOf(down), "identity_provider_unavailable");
  });

  test("a rejected token creates no principal", async () => {
    upserted.length = 0;
    await request("/internal/virtual-key", { auth: "Bearer nope" });
    assert.deepEqual(upserted, []);
  });

  test("a missing or wrong service token is a 404, even with a valid user token", async () => {
    for (const token of [null, "wrong", ""]) {
      const res = await request("/internal/virtual-key", { token });
      assert.equal(res.status, 404);
      assert.equal(await reasonOf(res), "not_found");
    }
  });

  test("the MCP token cannot use the gateway's route, and nothing is upserted", async () => {
    upserted.length = 0;
    const res = await request("/internal/virtual-key", { token: MCP });
    assert.equal(res.status, 404);
    assert.deepEqual(upserted, []);
  });

  test("contract routes that aren't built yet, and unknown ones, are 404 in the envelope", async () => {
    for (const [path, method] of [
      ["/", "GET"],
      ["/grants", "PUT"],
      ["/grants", "DELETE"],
      ["/grants/not-a-uuid", "DELETE"],
      ["/grants/6f1c2d3e-0b9e-4a71-8d11-123456789abc", "GET"],
      ["/connectors", "POST"],
      ["/credentials/brave", "POST"],
      ["/credentials/Brave", "PUT"],
      ["/internal/virtual-key", "POST"],
      ["/internal/virtual-key/", "GET"],
      ["/healthz", "POST"],
      ["//healthz", "GET"],
    ] as const) {
      const res = await request(path, { method });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal(res.headers.get("content-type"), "application/json");
      assert.deepEqual(await res.json(), {
        error: { message: "Not found", code: 404, reason: "not_found" },
      });
    }
  });

  test("GET /connectors lists for the verified principal", async () => {
    calls.length = 0;
    const res = await request("/connectors");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { connectors: [] });
    assert.deepEqual(calls, ["list id-of-sub-1"]);
  });

  test("PUT /credentials/{connector} passes the JSON body and returns the status only", async () => {
    calls.length = 0;
    const res = await request("/credentials/brave", {
      method: "PUT",
      body: JSON.stringify({ fields: { apiKey: "secret-value-123" } }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      connector: "brave",
      status: "own",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    assert.deepEqual(calls, [
      'put id-of-sub-1 brave {"fields":{"apiKey":"secret-value-123"}}',
    ]);
  });

  test("PUT with a body that isn't a JSON object is a 400 invalid_body, and nothing is written", async () => {
    calls.length = 0;
    for (const body of ["not json", "[1]", ""]) {
      const res = await request("/credentials/brave", {
        method: "PUT",
        body,
      });
      assert.equal(res.status, 400);
      assert.equal(await reasonOf(res), "invalid_body");
    }
    assert.deepEqual(calls, []);
  });

  test("an oversized PUT body is a 413", async () => {
    const res = await request("/credentials/brave", {
      method: "PUT",
      body: JSON.stringify({ fields: { apiKey: "x".repeat(70_000) } }),
    });
    assert.equal(res.status, 413);
  });

  test("the body is read only after the user token checks out", async () => {
    calls.length = 0;
    const res = await request("/credentials/brave", {
      method: "PUT",
      auth: "Bearer nope",
      body: "not json",
    });
    assert.equal(res.status, 401);
  });

  test("DELETE /credentials/{connector} answers 204 with no body", async () => {
    calls.length = 0;
    const res = await request("/credentials/brave", { method: "DELETE" });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    assert.deepEqual(calls, ["remove id-of-sub-1 brave"]);
  });

  test("GET /grants lists for the verified principal", async () => {
    calls.length = 0;
    const res = await request("/grants");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { grants: [], principals: [] });
    assert.deepEqual(calls, ["grants list id-of-sub-1"]);
  });

  test("POST /grants passes the body and answers 201 with the grant", async () => {
    calls.length = 0;
    const res = await request("/grants", {
      method: "POST",
      body: '{"connector":"brave","grantee":"everyone"}',
    });
    assert.equal(res.status, 201);
    assert.equal(((await res.json()) as { id: string }).id, GRANT_ID);
    assert.deepEqual(calls, [
      'grants create id-of-sub-1 {"connector":"brave","grantee":"everyone"}',
    ]);
  });

  test("POST /grants with a body that isn't a JSON object is a 400 invalid_body", async () => {
    calls.length = 0;
    for (const body of ["not json", "[1]", ""]) {
      const res = await request("/grants", { method: "POST", body });
      assert.equal(res.status, 400);
      assert.equal(await reasonOf(res), "invalid_body");
    }
    assert.deepEqual(calls, []);
  });

  test("DELETE /grants/{grantId} answers 204 with no body", async () => {
    calls.length = 0;
    const res = await request(`/grants/${GRANT_ID}`, { method: "DELETE" });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    assert.deepEqual(calls, [`grants revoke id-of-sub-1 ${GRANT_ID}`]);
  });

  test("the MCP token cannot use the grant routes", async () => {
    calls.length = 0;
    const res = await request("/grants", { token: MCP });
    assert.equal(res.status, 404);
    assert.deepEqual(calls, []);
  });

  test("POST /internal/token-exchange mints for the verified subject", async () => {
    const res = await request("/internal/token-exchange", { method: "POST" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      token: "internal-for-sub-1",
      expiresAt: "2026-12-01T00:01:00.000Z",
    });
  });

  test("token exchange needs the user's token, not an internal one", async () => {
    const res = await request("/internal/token-exchange", {
      method: "POST",
      auth: INTERNAL,
    });
    assert.equal(res.status, 401);
  });

  test("GET /internal/signing-keys is the MCP caller's and needs no user or internal token", async () => {
    const res = await request("/internal/signing-keys", {
      token: MCP,
      auth: null,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      keys: [
        {
          kty: "OKP",
          crv: "Ed25519",
          x: "abc",
          kid: "k1",
          notBefore: "2026-12-01T00:00:00.000Z",
          expiresAt: "2026-12-10T00:00:00.000Z",
        },
      ],
    });
    const gateway = await request("/internal/signing-keys", { auth: null });
    assert.equal(gateway.status, 404);
  });

  test("POST /internal/resolve takes the MCP token and an internal token, and looks the principal up", async () => {
    calls.length = 0;
    upserted.length = 0;
    const res = await request("/internal/resolve", {
      method: "POST",
      token: MCP,
      auth: INTERNAL,
      body: JSON.stringify({ connectors: ["brave"] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { resolved: {} });
    assert.deepEqual(calls, ['resolve id-of-sub-1 ["brave"]']);
    assert.deepEqual(
      upserted,
      [],
      "an internal-token route never creates a principal",
    );
    await request("/internal/resolve", {
      method: "POST",
      token: MCP,
      auth: INTERNAL,
      body: "{}",
    });
    assert.equal(calls.at(-1), "resolve id-of-sub-1 undefined");
  });

  test("GET /internal/summarizer/virtual-key takes the summarizer token and an internal token", async () => {
    lookup = (id) => Promise.resolve(`vk-for-${id}`);
    upserted.length = 0;
    const res = await request("/internal/summarizer/virtual-key", {
      token: SUMMARIZER,
      auth: INTERNAL,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { virtualKey: "vk-for-id-of-sub-1" });
    assert.deepEqual(upserted, [], "it never creates a principal");
    for (const init of [
      { token: SUMMARIZER, auth: VALID },
      { token: SUMMARIZER, auth: null },
    ])
      assert.equal(
        (await request("/internal/summarizer/virtual-key", init)).status,
        401,
      );
    const unknown = await request("/internal/summarizer/virtual-key", {
      token: SUMMARIZER,
      auth: "Bearer for-unknown-sub",
    });
    assert.equal(unknown.status, 401);
  });

  test("the gateway and MCP tokens get 404 on the summarizer's route, and the summarizer on theirs", async () => {
    for (const token of [GATEWAY, MCP]) {
      const res = await request("/internal/summarizer/virtual-key", {
        token,
        auth: INTERNAL,
      });
      assert.equal(res.status, 404, `token ${token[0]}`);
      assert.equal(await reasonOf(res), "not_found");
    }
    for (const [path, method] of [
      ["/internal/virtual-key", "GET"],
      ["/internal/resolve", "POST"],
      ["/internal/token-exchange", "POST"],
      ["/connectors", "GET"],
    ] as const) {
      const res = await request(path, {
        method,
        token: SUMMARIZER,
        auth: INTERNAL,
        body: method === "POST" ? "{}" : undefined,
      });
      assert.equal(res.status, 404, path);
    }
  });

  test("without a summarizer token, the summarizer's route is 404 for everyone", async () => {
    const disabled = await listen(
      (req, res) =>
        void createHandler({
          ...allDeps,
          config: {
            version: "x",
            serviceTokens: {
              gateway: GATEWAY,
              mcp: MCP,
              summarizer: undefined,
            },
          },
        })(req, res),
    );
    try {
      for (const token of [GATEWAY, MCP, SUMMARIZER]) {
        const res = await fetch(
          `${disabled.url}/internal/summarizer/virtual-key`,
          {
            headers: { [SERVICE_TOKEN_HEADER]: token, authorization: INTERNAL },
          },
        );
        assert.equal(res.status, 404, `token ${token[0]}`);
      }
    } finally {
      await disabled.close();
    }
  });

  test("the summarizer token reads the signing keys", async () => {
    const res = await request("/internal/signing-keys", {
      token: SUMMARIZER,
      auth: null,
    });
    assert.equal(res.status, 200);
  });

  test("resolve rejects a user token, a missing token, and the gateway's service token", async () => {
    for (const init of [
      { token: MCP, auth: VALID },
      { token: MCP, auth: null },
      { token: GATEWAY, auth: INTERNAL },
    ]) {
      const res = await request("/internal/resolve", {
        method: "POST",
        body: "{}",
        ...init,
      });
      assert.ok([401, 404].includes(res.status), `status ${res.status}`);
    }
  });

  test("resolve with a malformed connectors list is a 400", async () => {
    for (const body of ['{"connectors":"brave"}', '{"connectors":[1]}']) {
      const res = await request("/internal/resolve", {
        method: "POST",
        token: MCP,
        auth: INTERNAL,
        body,
      });
      assert.equal(res.status, 400);
    }
  });

  test("an internal token for a subject with no principal is a 401", async () => {
    const res = await request("/internal/resolve", {
      method: "POST",
      token: MCP,
      auth: "Bearer for-unknown-sub",
      body: "{}",
    });
    assert.equal(res.status, 401);
  });

  test("needs-reconnect answers 200 with the status for the MCP caller and passes the principal and connector on", async () => {
    calls.length = 0;
    const res = await request(
      "/internal/connections/constellation/needs-reconnect",
      { method: "POST", token: MCP, auth: INTERNAL },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "needs_reconnect" });
    assert.deepEqual(calls, ["needs-reconnect id-of-sub-1 constellation"]);
  });

  test("needs-reconnect answers the service's 404 no_credential for an API-key connector", async () => {
    const res = await request("/internal/connections/brave/needs-reconnect", {
      method: "POST",
      token: MCP,
      auth: INTERNAL,
    });
    assert.equal(res.status, 404);
    assert.equal(await reasonOf(res), "no_credential");
  });

  test("needs-reconnect is the MCP token's alone, with a valid internal token", async () => {
    const path = "/internal/connections/constellation/needs-reconnect";
    const gateway = await request(path, {
      method: "POST",
      token: GATEWAY,
      auth: INTERNAL,
    });
    assert.equal(gateway.status, 404);
    const user = await request(path, {
      method: "POST",
      token: MCP,
      auth: VALID,
    });
    assert.equal(user.status, 401);
  });

  test("POST /connect/{connector}/start needs the gateway token and a user token, and answers the URL", async () => {
    calls.length = 0;
    const res = await request("/connect/constellation/start", {
      method: "POST",
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      authorizationUrl: "https://as.example.invalid/authorize?x=1",
    });
    assert.deepEqual(calls, ["connect start id-of-sub-1 constellation"]);
    assert.equal(
      (
        await request("/connect/constellation/start", {
          method: "POST",
          auth: null,
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await request("/connect/constellation/start", {
          method: "POST",
          token: MCP,
        })
      ).status,
      404,
    );
    assert.equal(
      (await request("/connect/Constellation/start", { method: "POST" }))
        .status,
      404,
    );
  });

  test("POST /connect/{connector}/finish needs the gateway token and the user's token, passes principal, connector and body, and maps failures", async () => {
    calls.length = 0;
    const res = await request("/connect/constellation/finish", {
      method: "POST",
      body: '{"state":"s","code":"c"}',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
    assert.deepEqual(calls, [
      'connect finish id-of-sub-1 constellation {"state":"s","code":"c"}',
    ]);

    const failed = await request("/connect/constellation/finish", {
      method: "POST",
      body: '{"state":"exchange-fails","code":"c"}',
    });
    assert.equal(failed.status, 502);
    assert.equal(await reasonOf(failed), "token_exchange_failed");

    for (const init of [{ token: MCP }, { token: null }]) {
      const rejected = await request("/connect/constellation/finish", {
        method: "POST",
        body: "{}",
        ...init,
      });
      assert.equal(rejected.status, 404);
    }
    const anonymous = await request("/connect/constellation/finish", {
      method: "POST",
      auth: null,
      body: "{}",
    });
    assert.equal(anonymous.status, 401);
  });

  test("a Bifrost failure is a 502 bifrost_unavailable that doesn't echo the cause", async () => {
    lookup = () =>
      Promise.reject(
        new BifrostError("update virtual key", 500, "internal detail"),
      );
    const res = await request("/internal/virtual-key");
    assert.equal(res.status, 502);
    const body = JSON.stringify(await res.json());
    assert.match(body, /bifrost_unavailable/);
    assert.ok(!body.includes("internal detail"));
  });

  test("any other failure is a 500 internal_error without a stack", async () => {
    lookup = () => Promise.reject(new Error("db exploded at /app/secret/path"));
    const res = await request("/internal/virtual-key");
    assert.equal(res.status, 500);
    const body: unknown = await res.json();
    assert.deepEqual(body, {
      error: { message: "Internal error", code: 500, reason: "internal_error" },
    });
  });
});

describe("findRoute", () => {
  test("matches by method and exact path", () => {
    assert.equal(
      findRoute("GET", "/internal/virtual-key")?.route.key,
      "GET /internal/virtual-key",
    );
    assert.equal(findRoute("POST", "/internal/virtual-key"), undefined);
    assert.equal(findRoute("GET", "/internal/virtual-key/x"), undefined);
  });

  test("path parameters must fit their pattern, else there is no match", () => {
    const handle = () => Promise.resolve({});
    const routes: Route[] = [
      { key: "PUT /credentials/{connector}", auth: "user", handle },
      { key: "DELETE /grants/{grantId}", auth: "user", handle },
    ];
    const uuid = "6f1c2d3e-0b9e-4a71-8d11-123456789abc";
    assert.deepEqual(
      findRoute("PUT", "/credentials/pirate_weather", routes)?.params,
      {
        connector: "pirate_weather",
      },
    );
    assert.deepEqual(findRoute("DELETE", `/grants/${uuid}`, routes)?.params, {
      grantId: uuid,
    });
    for (const [method, path] of [
      ["PUT", "/credentials/Brave"],
      ["PUT", "/credentials/1brave"],
      ["PUT", `/credentials/${"a".repeat(33)}`],
      ["PUT", "/credentials/"],
      ["PUT", "/credentials/a/b"],
      ["DELETE", "/grants/not-a-uuid"],
      ["DELETE", `/grants/${uuid.toUpperCase()}`],
    ] as const)
      assert.equal(
        findRoute(method, path, routes),
        undefined,
        `${method} ${path}`,
      );
  });

  test("every implemented route is permitted to the caller its authentication belongs to", () => {
    for (const route of ROUTES) {
      // User-token routes are the gateway's; the internal-token and service-only routes are MCP's, except the
      // summarizer's own route. The signing keys are shared by MCP and the summarizer.
      const callers = CALLERS_OF[route.key] ?? [
        route.auth === "user" ? "gateway" : "mcp",
      ];
      for (const caller of Object.keys(CALLER_ROUTES) as Array<
        keyof typeof CALLER_ROUTES
      >)
        assert.equal(
          CALLER_ROUTES[caller].includes(route.key),
          callers.includes(caller),
          `${caller} ${route.key}`,
        );
    }
  });
});
