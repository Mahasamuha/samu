import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { BifrostClient, BifrostError } from "../src/bifrost.js";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function client(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const bifrost = new BifrostClient({
    bifrostAdminUrl: "http://bifrost.invalid:8080",
    bifrostAdminUser: "admin",
    bifrostAdminPassword: "pw",
    fetchFn: async (input, init) => {
      const call: Call = {
        url: input instanceof Request ? input.url : input.toString(),
        method: init?.method ?? "GET",
        headers: init?.headers as Record<string, string>,
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return respond(call);
    },
  });
  return { bifrost, calls };
}

describe("BifrostClient", () => {
  test("sends HTTP Basic auth with the admin account", async () => {
    const { bifrost, calls } = client(() => Response.json({}));
    await bifrost.deleteProviderKey("k");
    assert.equal(
      calls[0]?.headers.authorization,
      `Basic ${Buffer.from("admin:pw").toString("base64")}`,
    );
  });

  test("creates a provider key with the chosen id", async () => {
    const { bifrost, calls } = client(() => Response.json({}));
    await bifrost.createProviderKey({
      id: "anthropic-1",
      name: "anthropic-1",
      value: "sk-ant-x",
      models: ["m"],
    });
    assert.equal(calls[0]?.method, "POST");
    assert.equal(
      calls[0]?.url,
      "http://bifrost.invalid:8080/api/providers/anthropic/keys",
    );
    assert.deepEqual(calls[0]?.body, {
      id: "anthropic-1",
      name: "anthropic-1",
      value: "sk-ant-x",
      models: ["m"],
      weight: 1,
    });
  });

  test("deletes a provider key by id", async () => {
    const { bifrost, calls } = client(
      () => new Response(null, { status: 200 }),
    );
    await bifrost.deleteProviderKey("anthropic-1");
    assert.equal(calls[0]?.method, "DELETE");
    assert.match(
      calls[0]?.url ?? "",
      /\/providers\/anthropic\/keys\/anthropic-1$/,
    );
  });

  test("creates a virtual key pinned to the provider key and returns the generated value", async () => {
    const { bifrost, calls } = client(() =>
      Response.json({ virtual_key: { id: "vk-1", value: "sk-bf-generated" } }),
    );
    const created = await bifrost.createVirtualKey({
      name: "samu-p",
      providerKeyIds: ["pk"],
      allowedModels: ["m"],
      budget: { maxLimit: 10, resetDuration: "1M" },
    });
    assert.deepEqual(created, { id: "vk-1", value: "sk-bf-generated" });
    assert.deepEqual(calls[0]?.body, {
      name: "samu-p",
      is_active: true,
      provider_configs: [
        {
          provider: "anthropic",
          weight: 1,
          allowed_models: ["m"],
          key_ids: ["pk"],
        },
      ],
      budgets: [{ max_limit: 10, reset_duration: "1M" }],
    });
  });

  test("a create response without a value is an error", async () => {
    const { bifrost } = client(() =>
      Response.json({ virtual_key: { id: "vk-1" } }),
    );
    await assert.rejects(
      bifrost.createVirtualKey({
        name: "n",
        providerKeyIds: ["pk"],
        allowedModels: [],
        budget: { maxLimit: 1, resetDuration: "1M" },
      }),
      BifrostError,
    );
  });

  test("updates only what is given", async () => {
    const { bifrost, calls } = client(() => Response.json({}));
    await bifrost.updateVirtualKey("vk-1", { isActive: false });
    assert.equal(calls[0]?.method, "PUT");
    assert.ok(calls[0]?.url.endsWith("/api/governance/virtual-keys/vk-1"));
    assert.deepEqual(calls[0]?.body, { is_active: false });

    await bifrost.updateVirtualKey("vk-1", {
      providerKeyIds: ["pk2"],
      isActive: true,
    });
    assert.deepEqual(calls[1]?.body, {
      is_active: true,
      provider_configs: [
        { provider: "anthropic", weight: 1, key_ids: ["pk2"] },
      ],
    });
  });

  test("reads a virtual key's state and spend", async () => {
    const { bifrost } = client(() =>
      Response.json({
        virtual_key: {
          id: "vk-1",
          name: "samu-p",
          is_active: true,
          provider_configs: [{ provider: "anthropic", key_ids: ["pk"] }],
          budgets: [{ max_limit: 10, current_usage: 1.5 }],
        },
      }),
    );
    assert.deepEqual(await bifrost.getVirtualKey("vk-1"), {
      id: "vk-1",
      name: "samu-p",
      isActive: true,
      providerKeyIds: ["pk"],
      budgets: [{ maxLimit: 10, currentUsage: 1.5 }],
    });
  });

  test("reads provider keys from the nested keys list Bifrost returns on GET", async () => {
    const { bifrost } = client(() =>
      Response.json({
        virtual_key: {
          id: "vk-1",
          is_active: false,
          provider_configs: [
            {
              provider: "anthropic",
              keys: [{ key_id: "pk-a", value: { value: "" } }],
            },
          ],
        },
      }),
    );
    const info = await bifrost.getVirtualKey("vk-1");
    assert.deepEqual(info.providerKeyIds, ["pk-a"]);
    assert.equal(info.isActive, false);
  });

  test("finds virtual keys by exact name, paging through the substring search", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({
      id: `other-${i}`,
      name: `samu-p1-${i}`,
    }));
    const { bifrost, calls } = client((call) =>
      Response.json({
        virtual_keys: call.url.includes("offset=0")
          ? full
          : [
              { id: "vk-1", name: "samu-p1" },
              { id: "vk-2", name: "SAMU-P1" },
            ],
      }),
    );
    assert.deepEqual(await bifrost.findVirtualKeysByName("samu-p1"), [
      { id: "vk-1", name: "samu-p1" },
    ]);
    assert.equal(calls.length, 2);
    assert.equal(
      calls[0]?.url,
      "http://bifrost.invalid:8080/api/governance/virtual-keys?search=samu-p1&limit=100&offset=0",
    );
    assert.equal(calls[0]?.method, "GET");
  });

  test("a list with no virtual keys (null) finds nothing", async () => {
    const { bifrost } = client(() => Response.json({ virtual_keys: null }));
    assert.deepEqual(await bifrost.findVirtualKeysByName("samu-p1"), []);
  });

  test("deletes a virtual key by id; one already gone is fine, other errors are not", async () => {
    const ok = client(() => Response.json({}));
    await ok.bifrost.deleteVirtualKey("vk/1");
    assert.equal(ok.calls[0]?.method, "DELETE");
    assert.equal(
      ok.calls[0]?.url,
      "http://bifrost.invalid:8080/api/governance/virtual-keys/vk%2F1",
    );
    const gone = client(() => new Response("{}", { status: 404 }));
    await gone.bifrost.deleteVirtualKey("vk-1");
    const broken = client(() => new Response("{}", { status: 500 }));
    await assert.rejects(
      broken.bifrost.deleteVirtualKey("vk-1"),
      (e) => e instanceof BifrostError && e.status === 500,
    );
  });

  test("replaces a provider key's value in place with PUT, keeping its id", async () => {
    const { bifrost, calls } = client(() => Response.json({}));
    await bifrost.updateProviderKey({
      id: "anthropic-1",
      name: "anthropic-1",
      value: "sk-ant-new",
      models: ["m"],
    });
    assert.equal(calls[0]?.method, "PUT");
    assert.match(
      calls[0]?.url ?? "",
      /\/api\/providers\/anthropic\/keys\/anthropic-1$/,
    );
    assert.deepEqual(calls[0]?.body, {
      id: "anthropic-1",
      name: "anthropic-1",
      value: "sk-ant-new",
      models: ["m"],
      weight: 1,
    });
  });

  test("deleting a provider key that is already gone is not an error; other failures are", async () => {
    const gone = client(() => new Response("{}", { status: 404 }));
    await gone.bifrost.deleteProviderKey("k");
    const broken = client(() => new Response("{}", { status: 500 }));
    await assert.rejects(
      broken.bifrost.deleteProviderKey("k"),
      (e) => e instanceof BifrostError && e.status === 500,
    );
  });

  test("lists provider key ids, and an empty store (null) is an empty list", async () => {
    const some = client(() =>
      Response.json({
        keys: [{ id: "a", value: { value: "sk-a****" } }, { id: "b" }],
        total: 2,
      }),
    );
    assert.deepEqual(await some.bifrost.listProviderKeyIds(), ["a", "b"]);
    assert.match(
      some.calls[0]?.url ?? "",
      /\/api\/providers\/anthropic\/keys$/,
    );
    const none = client(() => Response.json({ keys: null, total: 0 }));
    assert.deepEqual(await none.bifrost.listProviderKeyIds(), []);
    const bad = client(() => Response.json({ nope: 1 }));
    await assert.rejects(bad.bifrost.listProviderKeyIds(), BifrostError);
  });

  test("error statuses become typed errors whose message redacts key values", async () => {
    const { bifrost } = client(
      () =>
        new Response(
          '{"error":"bad key sk-ant-secret-123","value":"sk-bf-zzz"}',
          {
            status: 400,
          },
        ),
    );
    await assert.rejects(
      bifrost.updateVirtualKey("vk", { isActive: true }),
      (e) =>
        e instanceof BifrostError &&
        e.status === 400 &&
        e.operation === "update virtual key" &&
        !e.message.includes("secret-123") &&
        !e.message.includes("sk-bf-zzz"),
    );
  });

  test("a JSON error body is redacted field by field: every value field, any sk- key or token in a string", async () => {
    const jwt = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";
    const body = JSON.stringify({
      error: { message: `rejected ${jwt} and sk-ant-secret-123` },
      keys: [{ id: "k", value: "plain-secret-without-prefix" }],
      value: "another-secret",
    });
    const { bifrost } = client(() => new Response(body, { status: 400 }));
    await assert.rejects(
      bifrost.updateVirtualKey("vk", { isActive: true }),
      (e) => {
        assert.ok(e instanceof BifrostError);
        for (const leaked of [
          "eyJhbGci",
          "secret-123",
          "plain-secret",
          "another-secret",
        ])
          assert.ok(!e.message.includes(leaked), leaked);
        assert.match(e.message, /<redacted>/);
        return true;
      },
    );
  });

  test("a body that is not JSON falls back to patterns over the text", async () => {
    const jwt = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl";
    const { bifrost } = client(
      () =>
        new Response(`<html>${jwt} sk-bf-zzz "value": "hidden"</html>`, {
          status: 502,
        }),
    );
    await assert.rejects(
      bifrost.deleteVirtualKey("vk"),
      (e) =>
        e instanceof BifrostError &&
        !e.message.includes("eyJhbGci") &&
        !e.message.includes("sk-bf-zzz") &&
        !e.message.includes("hidden"),
    );
  });

  test("network failures are typed errors without a status", async () => {
    const { bifrost } = client(() => {
      throw new TypeError("fetch failed http://bifrost.invalid:8080");
    });
    await assert.rejects(
      bifrost.deleteProviderKey("k"),
      (e) =>
        e instanceof BifrostError &&
        e.status === undefined &&
        !e.message.includes("bifrost.invalid"),
    );
  });
});
