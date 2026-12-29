/**
 * Dev: whether the request itself asked for the app's /favicon.ico, under its
 * basePath and optionally after a locale, rather than a rewrite resolving it
 * to /favicon.ico.
 *
 * `next dev` answers an unmatched request with an empty 404, without
 * building the 404 page, only when its final pathname is a bare /favicon.ico
 * (router-server.ts). That pathname keeps the request's basePath, and with
 * i18n the locale it was given or inferred (resolve-routes.ts), so with a
 * basePath or i18n such a request builds /404, css-global error included.
 * Only a rewrite to a bare /favicon.ico gets the empty 404 there.
 */
export function isPagesDevOwnFaviconRequest(
  requestPathname: string,
  basePath: string,
  locales: readonly string[] | undefined,
): boolean {
  let pathname = requestPathname;
  if (basePath && pathname.startsWith(`${basePath}/`)) pathname = pathname.slice(basePath.length);
  if (pathname === "/favicon.ico") return true;
  if (!locales) return false;
  const slash = pathname.indexOf("/", 1);
  if (slash === -1 || pathname.slice(slash) !== "/favicon.ico") return false;
  const segment = pathname.slice(1, slash).toLowerCase();
  return locales.some((locale) => locale.toLowerCase() === segment);
}
