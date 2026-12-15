import createMiddleware from "next-intl/middleware";
import type { NextRequest } from "next/server";

const alwaysPrefix = createMiddleware({
  locales: ["en", "de"],
  defaultLocale: "en",
  localePrefix: "always",
});

// localePrefix "never" never serves a locale-prefixed URL. /en/plain answers
// 307 to /plain, and /plain is rewritten to /en/plain. Prerender must still
// render /en/plain and /de/plain. https://github.com/cloudflare/vinext/issues/5238
const neverPrefix = createMiddleware({
  locales: ["en", "de"],
  defaultLocale: "en",
  localePrefix: "never",
});

function isNeverPrefixPath(pathname: string): boolean {
  return (
    pathname === "/plain" ||
    pathname.startsWith("/plain/") ||
    /^\/(en|de)\/plain(?:\/|$)/.test(pathname)
  );
}

export default function middleware(request: NextRequest) {
  if (isNeverPrefixPath(request.nextUrl.pathname)) {
    return neverPrefix(request);
  }
  return alwaysPrefix(request);
}

// Match nodejs.org's routing: middleware negotiates the root redirect, while
// the locale layout supplies setRequestLocale() for locale-prefixed pages.
// The plain paths are the localePrefix "never" case and must not cover /ssg.
export const config = {
  matcher: [
    "/",
    "/plain",
    "/plain/:path*",
    "/en/plain",
    "/en/plain/:path*",
    "/de/plain",
    "/de/plain/:path*",
  ],
};
