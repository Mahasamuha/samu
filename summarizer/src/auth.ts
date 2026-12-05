import { timingSafeEqual } from "node:crypto";
import { HttpError } from "@samu/server-kit";

/**
 * Checks the MCP service's token from the `x-samu-service-token` header, in constant time.
 * @throws HttpError 401 `unauthorized` when it is missing or wrong.
 */
export function requireServiceToken(
  presented: string | undefined,
  expected: string,
): void {
  const a = Buffer.from(presented ?? "", "utf8");
  const b = Buffer.from(expected, "utf8");
  // timingSafeEqual needs equal lengths; comparing against itself on a mismatch keeps the work constant.
  const sameLength = a.length === b.length;
  const equal = timingSafeEqual(sameLength ? a : b, b);
  if (!(sameLength && equal && presented !== undefined))
    throw new HttpError(401, "Invalid service token");
}
