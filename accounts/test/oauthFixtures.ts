// Shared by the OAuth tests: the fake upstream MCP server and authorization server, and a fetch that answers by URL.
import { OAuthClient } from "../src/oauth.js";

export const UPSTREAM = "https://mcp.example.invalid/mcp";
export const PRM_URL =
  "https://mcp.example.invalid/.well-known/oauth-protected-resource/mcp";
export const ISSUER = "https://as.example.invalid";
export const AS_URL =
  "https://as.example.invalid/.well-known/oauth-authorization-server";
export const CLIENT_ID =
  "https://gateway.example.invalid/oauth/client-metadata.json";

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

export const prm = (overrides: Record<string, unknown> = {}) => ({
  resource: UPSTREAM,
  authorization_servers: [ISSUER],
  ...overrides,
});

export const asMetadata = (overrides: Record<string, unknown> = {}) => ({
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  revocation_endpoint: `${ISSUER}/revoke`,
  code_challenge_methods_supported: ["S256"],
  authorization_response_iss_parameter_supported: true,
  ...overrides,
});

export interface Call {
  url: string;
  method: string;
  redirect: RequestRedirect | undefined;
  body: URLSearchParams;
}
export type Handler = (call: Call) => Response | Promise<Response>;

/** A fetch answering by exact URL; any other URL answers 404 and is recorded. */
export function fakeFetch(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      body: new URLSearchParams(
        typeof init?.body === "string" || init?.body instanceof URLSearchParams
          ? init.body.toString()
          : "",
      ),
    };
    calls.push(call);
    const handler = routes[url];
    return handler ? handler(call) : new Response("nope", { status: 404 });
  };
  return { fetchFn, calls };
}

/** The routes of a healthy upstream: its protected-resource metadata and its authorization server's. */
export const goodRoutes = (): Record<string, Handler> => ({
  [PRM_URL]: () => json(prm()),
  [AS_URL]: () => json(asMetadata()),
});

/** A fetch that only ends when the guard's timeout aborts it. */
export const hangingFetch: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) =>
    init?.signal?.addEventListener("abort", () =>
      reject(new DOMException("aborted", "TimeoutError")),
    ),
  );

/** A real `OAuthClient` over a fake fetch. */
export function makeOAuth(
  routes: Record<string, Handler>,
  options: { timeoutMs?: number; maxBodyBytes?: number } = {},
) {
  const fake = fakeFetch(routes);
  return {
    ...fake,
    oauth: new OAuthClient({
      clientId: CLIENT_ID,
      fetchFn: fake.fetchFn,
      ...options,
    }),
  };
}
