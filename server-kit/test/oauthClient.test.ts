import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { APP_REDIRECT_URI, clientMetadataUrl } from "../src/oauthClient.js";

describe("oauthClient", () => {
  test("the client ID is the metadata document under the public base URL", () => {
    assert.equal(
      clientMetadataUrl("https://samu.example.invalid"),
      "https://samu.example.invalid/oauth/client-metadata.json",
    );
  });

  test("the redirect URI is a private-use scheme with a path (RFC 8252)", () => {
    assert.match(APP_REDIRECT_URI, /^[a-z][a-z0-9.]*\.[a-z0-9.]+:\/[^/]/);
  });
});
