import { describeFetchError } from "@samu/server-kit";
import type { Config } from "./config.js";

/** Bifrost could not be reached, or answered with an error status. Messages never carry secrets. */
export class BifrostError extends Error {
  constructor(
    readonly operation: string,
    /** HTTP status, or undefined when no response came (network failure, timeout, unreadable body). */
    readonly status: number | undefined,
    detail: string,
  ) {
    super(
      `Bifrost ${operation} failed${status === undefined ? "" : ` with ${status}`}: ${detail}`,
    );
    this.name = "BifrostError";
  }
}

export interface BudgetSpec {
  /** Dollars. */
  maxLimit: number;
  /** Bifrost duration, e.g. "1M". */
  resetDuration: string;
}

export interface CreateProviderKey {
  id: string;
  name: string;
  value: string;
  models: string[];
}

/** Same shape as create: Bifrost's update replaces the key's definition, including its value. */
export type UpdateProviderKey = CreateProviderKey;

export interface CreateVirtualKey {
  name: string;
  providerKeyIds: string[];
  allowedModels: string[];
  budget: BudgetSpec;
}

export interface UpdateVirtualKey {
  providerKeyIds?: string[];
  allowedModels?: string[];
  isActive?: boolean;
  budget?: BudgetSpec;
}

export interface VirtualKeyInfo {
  id: string;
  name: string;
  isActive: boolean;
  providerKeyIds: string[];
  budgets: Array<{ maxLimit: number; currentUsage: number }>;
}

/** The slice of Bifrost's management API that accounts uses. An interface so the logic on top can be tested. */
export interface BifrostAdmin {
  createProviderKey(key: CreateProviderKey): Promise<void>;
  /**
   * Replaces the value of an existing provider key in place; virtual keys pinned to it stay pinned
   * (docs/phase4-notes.md, V1 follow-up 2).
   */
  updateProviderKey(key: UpdateProviderKey): Promise<void>;
  /** Ids of every Anthropic provider key in Bifrost. */
  listProviderKeyIds(): Promise<string[]>;
  /** Deletes a provider key; one that is already gone is not an error. A virtual key still pinned to it is left with no keys, so re-pin those first. */
  deleteProviderKey(id: string): Promise<void>;
  /** Returns the generated key value, which Bifrost only ever shows here. */
  createVirtualKey(
    key: CreateVirtualKey,
  ): Promise<{ id: string; value: string }>;
  updateVirtualKey(id: string, update: UpdateVirtualKey): Promise<void>;
  getVirtualKey(id: string): Promise<VirtualKeyInfo>;
  /** Every virtual key whose name is exactly `name` (at most one: Bifrost refuses duplicate names). */
  findVirtualKeysByName(
    name: string,
  ): Promise<Array<{ id: string; name: string }>>;
  /** Deletes a virtual key; one that is already gone is not an error. */
  deleteVirtualKey(id: string): Promise<void>;
}

const PROVIDER = "anthropic";
const REQUEST_TIMEOUT_MS = 10_000;
/** Page size for the virtual key list; Bifrost's default is 25. */
const LIST_PAGE_SIZE = 100;
/** Enough to see what Bifrost complained about; its error bodies can echo key values, which are redacted. */
const DETAIL_LIMIT = 200;

export interface BifrostClientOptions extends Pick<
  Config,
  "bifrostAdminUrl" | "bifrostAdminUser" | "bifrostAdminPassword"
> {
  fetchFn?: typeof fetch;
}

/**
 * Bifrost's management API over HTTP Basic with the admin account. Request shapes and behavior were verified on
 * v2.3.1 (docs/phase4-notes.md V1); provider key update and delete: docs/phase4-notes.md, "V1 follow-up 2"; virtual key listing and deletion: docs/phase4-notes.md, "V1 follow-up".
 */
export class BifrostClient implements BifrostAdmin {
  private readonly authorization: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: BifrostClientOptions) {
    this.authorization = `Basic ${Buffer.from(`${options.bifrostAdminUser}:${options.bifrostAdminPassword}`).toString("base64")}`;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async createProviderKey(key: CreateProviderKey): Promise<void> {
    await this.call(
      "create provider key",
      "POST",
      `/providers/${PROVIDER}/keys`,
      {
        id: key.id,
        name: key.name,
        value: key.value,
        models: key.models,
        weight: 1,
      },
    );
  }

  async updateProviderKey(key: UpdateProviderKey): Promise<void> {
    await this.call(
      "update provider key",
      "PUT",
      `/providers/${PROVIDER}/keys/${encodeURIComponent(key.id)}`,
      {
        id: key.id,
        name: key.name,
        value: key.value,
        models: key.models,
        weight: 1,
      },
    );
  }

  async listProviderKeyIds(): Promise<string[]> {
    const body = await this.call(
      "list provider keys",
      "GET",
      `/providers/${PROVIDER}/keys`,
    );
    const keys = (body as { keys?: unknown } | undefined)?.keys;
    if (keys === null) return [];
    if (!Array.isArray(keys))
      throw new BifrostError(
        "list provider keys",
        undefined,
        "response has no key list",
      );
    return (keys as Array<Record<string, unknown>>).flatMap((key) =>
      typeof key.id === "string" ? [key.id] : [],
    );
  }

  async deleteProviderKey(id: string): Promise<void> {
    try {
      await this.call(
        "delete provider key",
        "DELETE",
        `/providers/${PROVIDER}/keys/${encodeURIComponent(id)}`,
      );
    } catch (e) {
      if (e instanceof BifrostError && e.status === 404) return;
      throw e;
    }
  }

  async createVirtualKey(
    key: CreateVirtualKey,
  ): Promise<{ id: string; value: string }> {
    const body = await this.call(
      "create virtual key",
      "POST",
      "/governance/virtual-keys",
      {
        name: key.name,
        is_active: true,
        provider_configs: [
          providerConfig(key.providerKeyIds, key.allowedModels),
        ],
        budgets: [budget(key.budget)],
      },
    );
    const created = objectField(body, "virtual_key");
    const id = created?.id;
    const value = created?.value;
    if (typeof id !== "string" || typeof value !== "string" || value === "")
      throw new BifrostError(
        "create virtual key",
        undefined,
        "response has no virtual key id and value",
      );
    return { id, value };
  }

  async updateVirtualKey(id: string, update: UpdateVirtualKey): Promise<void> {
    const body: Record<string, unknown> = {};
    if (update.isActive !== undefined) body.is_active = update.isActive;
    if (update.providerKeyIds)
      body.provider_configs = [
        providerConfig(update.providerKeyIds, update.allowedModels),
      ];
    if (update.budget) body.budgets = [budget(update.budget)];
    await this.call(
      "update virtual key",
      "PUT",
      `/governance/virtual-keys/${encodeURIComponent(id)}`,
      body,
    );
  }

  async getVirtualKey(id: string): Promise<VirtualKeyInfo> {
    const body = await this.call(
      "get virtual key",
      "GET",
      `/governance/virtual-keys/${encodeURIComponent(id)}`,
    );
    const key = objectField(body, "virtual_key");
    if (!key || typeof key.id !== "string")
      throw new BifrostError(
        "get virtual key",
        undefined,
        "response has no virtual key",
      );
    const configs = Array.isArray(key.provider_configs)
      ? (key.provider_configs as Array<Record<string, unknown>>)
      : [];
    const budgets = Array.isArray(key.budgets)
      ? (key.budgets as Array<Record<string, unknown>>)
      : [];
    return {
      id: key.id,
      name: typeof key.name === "string" ? key.name : "",
      isActive: key.is_active === true,
      providerKeyIds: configs.flatMap((config) =>
        Array.isArray(config.key_ids)
          ? config.key_ids.filter((k): k is string => typeof k === "string")
          : Array.isArray(config.keys)
            ? (config.keys as Array<Record<string, unknown>>)
                .map((k) => k.key_id ?? k.id)
                .filter((k): k is string => typeof k === "string")
            : [],
      ),
      budgets: budgets.map((b) => ({
        maxLimit: Number(b.max_limit ?? 0),
        currentUsage: Number(b.current_usage ?? 0),
      })),
    };
  }

  async findVirtualKeysByName(
    name: string,
  ): Promise<Array<{ id: string; name: string }>> {
    // `search` is a case-insensitive substring match, so the exact comparison is done here.
    const found: Array<{ id: string; name: string }> = [];
    for (let offset = 0; ; offset += LIST_PAGE_SIZE) {
      const body = await this.call(
        "list virtual keys",
        "GET",
        `/governance/virtual-keys?search=${encodeURIComponent(name)}&limit=${LIST_PAGE_SIZE}&offset=${offset}`,
      );
      const page =
        typeof body === "object" && body !== null
          ? ((body as Record<string, unknown>).virtual_keys ?? [])
          : [];
      if (!Array.isArray(page))
        throw new BifrostError(
          "list virtual keys",
          undefined,
          "response has no virtual key list",
        );
      for (const entry of page as Array<Record<string, unknown>>)
        if (typeof entry.id === "string" && entry.name === name)
          found.push({ id: entry.id, name });
      if (page.length < LIST_PAGE_SIZE) return found;
    }
  }

  async deleteVirtualKey(id: string): Promise<void> {
    try {
      await this.call(
        "delete virtual key",
        "DELETE",
        `/governance/virtual-keys/${encodeURIComponent(id)}`,
      );
    } catch (e) {
      if (e instanceof BifrostError && e.status === 404) return;
      throw e;
    }
  }

  private async call(
    operation: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchFn(
        `${this.options.bifrostAdminUrl}/api${path}`,
        {
          method,
          headers: {
            authorization: this.authorization,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch (e) {
      // Name and system error code only: fetch's message can include the request URL.
      throw new BifrostError(operation, undefined, describeFetchError(e));
    }
    const text = await response.text().catch(() => "");
    if (!response.ok)
      throw new BifrostError(operation, response.status, redact(text));
    if (text === "") return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new BifrostError(operation, undefined, "response is not JSON");
    }
  }
}

function providerConfig(keyIds: string[], allowedModels?: string[]) {
  return {
    provider: PROVIDER,
    weight: 1,
    ...(allowedModels ? { allowed_models: allowedModels } : {}),
    key_ids: keyIds,
  };
}

function budget(spec: BudgetSpec) {
  return { max_limit: spec.maxLimit, reset_duration: spec.resetDuration };
}

function objectField(
  body: unknown,
  name: string,
): Record<string, unknown> | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)[name];
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Secrets Bifrost's error bodies can echo: provider and virtual keys, and bearer tokens. */
const KEY_PATTERN = /sk-[\w-]+/g;
const JWT_PATTERN = /eyJ[\w-]+\.[\w-]+\.[\w-]*/g;

function maskText(text: string): string {
  return text
    .replace(KEY_PATTERN, "sk-<redacted>")
    .replace(JWT_PATTERN, "<jwt-redacted>");
}

/** Masks every `value` string field (where Bifrost puts key values) and any key or token inside a string. */
function maskJson(node: unknown): unknown {
  if (typeof node === "string") return maskText(node);
  if (Array.isArray(node)) return node.map(maskJson);
  if (typeof node !== "object" || node === null) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, child]) => [
      key,
      key === "value" && typeof child === "string"
        ? "<redacted>"
        : maskJson(child),
    ]),
  );
}

/**
 * An error body made safe for the log. A JSON body is masked field by field, which catches a value whatever its
 * escaping or position; anything else (a proxy's HTML page, a truncated body) falls back to patterns over the text.
 */
function redact(text: string): string {
  let masked: string;
  try {
    masked = JSON.stringify(maskJson(JSON.parse(text)));
  } catch {
    masked = maskText(text).replace(
      /"value"\s*:\s*"[^"]*"/g,
      '"value":"<redacted>"',
    );
  }
  return masked.slice(0, DETAIL_LIMIT);
}
