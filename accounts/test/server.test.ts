import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { HttpError } from "@samu/server-kit";
import { listen, type LocalServer } from "@samu/server-kit/testing";
import { CALLER_ROUTES } from "../src/auth.js";
import { BifrostError } from "../src/bifrost.js";
import type { Principal } from "../src/principals.js";
import { createHandler, findRoute, type Deps } from "../src/server.js";

const GATEWAY = "g".repeat(40);
const MCP = "m".repeat(40);
const VALID = "Bearer valid-user-token";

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

describe("server", () => {
  let dbUp = false;
  let local: LocalServer;
  let lookup: (principalId: string) => Promise<string>;
  const refreshed: string[] = [];
  const upserted: string[] = [];

  const request = (
    path: string,
    init: { method?: string; token?: string | null; auth?: string | null } = {},
  ) =>
    fetch(`${local.url}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.token === null
          ? {}
          : { "x-samu-service-token": init.token ?? GATEWAY }),
        ...(init.auth === null ? {} : { authorization: init.auth ?? VALID }),
      },
    });

  const reasonOf = async (res: Response) =>
    ((await res.json()) as { error: { reason: string } }).error.reason;

  before(async () => {
    const deps: Deps = {
      config: {
        version: "1.2.3",
        serviceTokens: { gateway: GATEWAY, mcp: MCP },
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
      principals: {
        upsertBySubject: (subject) => {
          upserted.push(subject);
          return Promise.resolve(principal(subject));
        },
      },
      profiles: { refreshIfStale: (p) => void refreshed.push(p.id) },
      virtualKeys: { lookup: (id) => lookup(id) },
    };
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
      ["/connectors", "GET"],
      ["/credentials/brave", "PUT"],
      ["/internal/resolve", "POST"],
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
    const routes = [
      { key: "PUT /credentials/{connector}", handle },
      { key: "DELETE /grants/{id}", handle },
    ];
    const uuid = "6f1c2d3e-0b9e-4a71-8d11-123456789abc";
    assert.deepEqual(
      findRoute("PUT", "/credentials/pirate_weather", routes)?.params,
      {
        connector: "pirate_weather",
      },
    );
    assert.deepEqual(findRoute("DELETE", `/grants/${uuid}`, routes)?.params, {
      id: uuid,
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

  test("every implemented route is in some caller's permission list", () => {
    const permitted = new Set(Object.values(CALLER_ROUTES).flat());
    const route = findRoute("GET", "/internal/virtual-key")?.route;
    assert.ok(route && permitted.has(route.key));
  });
});
