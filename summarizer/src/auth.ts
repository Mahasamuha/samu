import { HttpError, tokenMatches } from "@samu/server-kit";

/**
 * Checks the MCP service's token from the `x-samu-service-token` header, in constant time.
 * @throws HttpError 401 `unauthorized` when it is missing or wrong.
 */
export function requireServiceToken(
  presented: string | undefined,
  expected: string,
): void {
  if (!tokenMatches(presented, expected))
    throw new HttpError(401, "Invalid service token");
}
