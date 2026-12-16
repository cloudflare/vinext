import { normalizePathnameForRouteMatch } from "../routing/utils.js";

/**
 * Key a public file by the normalized pathname a request for it matches with.
 *
 * Request pathnames are decoded once per segment with path delimiters kept
 * encoded, so `public/a b.txt` is `/a b.txt` and `public/C#.txt` is
 * `/C%23.txt`. Keying only this form keeps a double-encoded alias such as
 * `/a%2520b.txt`, which middleware matchers see as `/a%20b.txt`, from
 * reaching `public/a b.txt`.
 */
export function publicFileRouteKey(pathname: string): string {
  return normalizePathnameForRouteMatch(
    pathname
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/"),
  );
}

/**
 * The public file a URL pathname names: its route key, and the URL pathname an
 * asset server decodes once to the file's name. As in Next.js, each segment
 * decoded once is part of the name, so `/a%2520b.txt` names `public/a%20b.txt`.
 * Dot and empty segments resolve as request normalization resolves them.
 *
 * The URL comes from the pathname, not the key, because keys are not unique:
 * `public/a%23.txt` and `public/a%2523.txt` share one.
 */
export function resolvePublicFileUrlPathname(
  pathname: string,
): { routeKey: string; urlPathname: string } | null {
  const names: string[] = [];
  for (const segment of pathname.split("/")) {
    let name: string;
    try {
      name = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (name === "" || name === ".") continue;
    if (name === "..") names.pop();
    else names.push(name);
  }
  const segments = names.map((name) => encodeURIComponent(name));
  return {
    routeKey: `/${segments.map((segment) => normalizePathnameForRouteMatch(segment)).join("/")}`,
    urlPathname: `/${segments.join("/")}`,
  };
}
