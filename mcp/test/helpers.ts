import { afterEach, mock } from "node:test";
import type { Config } from "../src/config.js";
import type {
  ConnectionStatus,
  Credential,
  CredentialSource,
} from "../src/credentials.js";
import { HttpError } from "@samu/server-kit";

// Stubs made with the global mock are undone after every test in the importing file.
afterEach(() => mock.restoreAll());

export const FAKE_KEY = "test-key-do-not-leak";

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    version: "test",
    port: 0,
    accountsUrl: "http://accounts.invalid",
    accountsMcpToken: "mcp-token-test",
    searchCountry: "us",
    searchMaxChars: 1000,
    searchMaxPages: 3,
    weatherUnits: "us",
    maxBodyBytes: 64 * 1024,
    filesMaxResults: 20,
    filesMaxDocuments: 5,
    filesMaxDocumentBytes: 16_384,
    summarizer: undefined,
    ...overrides,
  };
}

export interface FetchCall {
  url: URL;
  headers: Record<string, string>;
}

/** A Response, an Error (a network failure), or any JSON-able value. */
type Reply = unknown;

/**
 * Replaces globalThis.fetch for the current test. `route` receives each request URL and returns a JSON-able
 * value (200), a Response, or an Error (thrown as a network failure). The mock is restored by the test context.
 */
export function stubFetch(route: (url: URL) => Reply): FetchCall[] {
  const calls: FetchCall[] = [];
  mock.method(
    globalThis,
    "fetch",
    (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({
        url,
        headers: { ...(init?.headers as Record<string, string> | undefined) },
      });
      const reply = route(url);
      if (reply instanceof Error) return Promise.reject(reply);
      if (reply instanceof Response) return Promise.resolve(reply);
      return Promise.resolve(
        new Response(JSON.stringify(reply), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  );
  return calls;
}

/** Credentials by connector id, as accounts would resolve them for the caller under test. */
export type FakeCredentials = Record<string, Credential>;

export const ALL_KEYS: FakeCredentials = {
  brave: { fields: { apiKey: FAKE_KEY } },
  pirate_weather: { fields: { apiKey: FAKE_KEY } },
  plex: { fields: { token: FAKE_KEY, url: "https://127.0.0.1:32400" } },
};

export interface FakeCredentialSource extends CredentialSource {
  requests: Array<{
    authorization: string;
    connectors: readonly string[] | undefined;
  }>;
  /** The connectors reported as needing a reconnect, with the authorization presented. */
  reconnects: Array<{ authorization: string; connector: string }>;
  /** What accounts answers to needs-reconnect: dead by default; "fail" makes it unreachable. */
  reconnectAnswer: ConnectionStatus | "fail";
}

/**
 * A credential source that answers from `credentials`, honoring the requested connector list like accounts does,
 * and records each request.
 */
export function fakeCredentials(
  credentials: FakeCredentials = ALL_KEYS,
): FakeCredentialSource {
  const requests: Array<{
    authorization: string;
    connectors: readonly string[] | undefined;
  }> = [];
  const reconnects: Array<{ authorization: string; connector: string }> = [];
  const source: FakeCredentialSource = {
    requests,
    reconnects,
    reconnectAnswer: "needs_reconnect",
    markNeedsReconnect: (authorization: string, connector: string) => {
      reconnects.push({ authorization, connector });
      return source.reconnectAnswer === "fail"
        ? Promise.reject(new HttpError(503, "down", {}, "accounts_unavailable"))
        : Promise.resolve(source.reconnectAnswer);
    },
    resolve: (authorization, connectors) => {
      requests.push({ authorization, connectors });
      return Promise.resolve(
        Object.fromEntries(
          Object.entries(credentials).filter(
            ([id]) => !connectors || connectors.includes(id),
          ),
        ),
      );
    },
  };
  return source;
}
