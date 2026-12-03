import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { APP_REDIRECT_URI, clientMetadataUrl } from "@samu/server-kit";
import { clientMetadata } from "../src/connect.js";

describe("clientMetadata", () => {
  test("is the CIMD for Samu, built from the public base URL alone", () => {
    const base = "https://samu.example.invalid";
    assert.deepEqual(clientMetadata(base), {
      client_id: clientMetadataUrl(base),
      client_name: "Samu",
      redirect_uris: [APP_REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });
});
