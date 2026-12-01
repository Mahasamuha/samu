/** A canonical lowercase UUID, as in a path segment or a stored id. */
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A connector id: lowercase letters, digits and underscores, starting with a letter, up to 32 characters. */
export const CONNECTOR_ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

/** A route in a method + path-pattern table. */
export interface KeyedRoute {
  /** `METHOD path`, with `{name}` for one path segment, e.g. `DELETE /grants/{id}`. */
  key: string;
}

/**
 * Finds the route for a request. Patterns match segment by segment; a `{name}` segment captures its value only if the
 * value fits `paramPatterns[name]`, so a malformed parameter is no match (a 404), never a handler's problem.
 * A `{name}` with no entry in `paramPatterns` never matches. Pass the raw request target path (see `pathname`).
 * @returns The first matching route and its captured parameters; undefined when none matches.
 */
export function matchRoute<R extends KeyedRoute>(
  method: string,
  pathname: string,
  routes: readonly R[],
  paramPatterns: Readonly<Record<string, RegExp>>,
): { route: R; params: Record<string, string> } | undefined {
  const segments = pathname.split("/");
  for (const route of routes) {
    const [routeMethod, routePath = ""] = route.key.split(" ");
    if (routeMethod !== method) continue;
    const pattern = routePath.split("/");
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const fits = pattern.every((part, i) => {
      const segment = segments[i] ?? "";
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      if (!name) return part === segment;
      if (!paramPatterns[name]?.test(segment)) return false;
      params[name] = segment;
      return true;
    });
    if (fits) return { route, params };
  }
  return undefined;
}
