import type { ServerResponse } from "node:http";
import {
  APP_REDIRECT_URI,
  clientMetadataUrl,
  sendJson,
} from "@samu/server-kit";

/** The Client ID Metadata Document for Samu (docs/phase4-api.md §2), built from the public base URL alone. */
export function clientMetadata(publicBaseUrl: string): Record<string, unknown> {
  return {
    client_id: clientMetadataUrl(publicBaseUrl),
    client_name: "Samu",
    redirect_uris: [APP_REDIRECT_URI],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/** Answers `GET /oauth/client-metadata.json`. */
export function sendClientMetadata(
  res: ServerResponse,
  publicBaseUrl: string,
): void {
  sendJson(res, 200, clientMetadata(publicBaseUrl), {
    "cache-control": "public, max-age=3600",
  });
}
