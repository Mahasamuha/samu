import { afterEach, mock } from "node:test";
import { HttpError } from "@samu/server-kit";
import type { Config } from "../src/config.js";
import type { VirtualKeyCache } from "@samu/server-kit";

// Stubs made with the global mock are undone after every test in the importing file.
afterEach(() => mock.restoreAll());

export const MCP_TOKEN = "mcp-token-test";
export const INTERNAL = "Bearer valid-internal-token";
export const VIRTUAL_KEY = "sk-bf-test-do-not-leak";

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    version: "test",
    port: 0,
    accountsUrl: "http://accounts.invalid",
    accountsSummarizerToken: "summarizer-token-test",
    mcpToken: MCP_TOKEN,
    upstreamUrl: "http://filter.invalid",
    model: "test-model",
    maxDocuments: 3,
    maxInputBytes: 1000,
    maxOutputTokens: 200,
    ...overrides,
  };
}

/** A Responses API body whose message output is `text`. */
export function modelReply(
  text: string,
  usage = { input_tokens: 120, output_tokens: 30 },
) {
  return {
    output: [
      { type: "reasoning", summary: [] },
      { type: "message", content: [{ type: "output_text", text }] },
    ],
    usage,
  };
}

/** The URL a mocked fetch was called with. */
export function urlOf(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/** A request init's header object and string body. */
export function initOf(init: RequestInit | undefined): {
  headers: Record<string, string>;
  body: string;
} {
  return {
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: typeof init?.body === "string" ? init.body : "",
  };
}

/** Counts calls and answers like accounts would. */
export function fakeVirtualKeys(
  behavior: () => string = () => VIRTUAL_KEY,
): Pick<VirtualKeyCache, "get" | "drop"> & {
  gets: string[];
  drops: string[];
} {
  const gets: string[] = [];
  const drops: string[] = [];
  return {
    gets,
    drops,
    get: (subject) => {
      gets.push(subject);
      try {
        return Promise.resolve(behavior());
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error("failed"));
      }
    },
    drop: (subject) => void drops.push(subject),
  };
}

/** Accepts INTERNAL as the subject "sub-1", and counts calls. */
export function fakeVerifier() {
  const calls: Array<string | undefined> = [];
  return {
    calls,
    verify: (authorization: string | undefined) => {
      calls.push(authorization);
      if (authorization !== INTERNAL)
        return Promise.reject(new HttpError(401, "Invalid token"));
      return Promise.resolve({ subject: "sub-1" });
    },
  };
}
