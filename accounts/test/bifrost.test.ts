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
