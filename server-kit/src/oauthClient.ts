/** The app's redirect URI for an OAuth connect (RFC 8252; docs/phase4-api.md §2). A constant, not config. */
export const APP_REDIRECT_URI = "com.mahasamuha.assistant.connect:/callback";

/** The URL of Samu's Client ID Metadata Document, which is also its OAuth `client_id`. */
export function clientMetadataUrl(publicBaseUrl: string): string {
  return `${publicBaseUrl}/oauth/client-metadata.json`;
}
