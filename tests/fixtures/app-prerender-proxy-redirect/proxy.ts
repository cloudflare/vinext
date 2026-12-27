import { NextResponse, type NextRequest } from "next/server";

// Mirrors next-intl's `localePrefix: "never"`: a prefixed URL is redirected to
// the unprefixed one, and an unprefixed URL is rewritten to the default locale.
const locales = ["en", "nl"];

export default function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const [, first, ...rest] = pathname.split("/");
  if (locales.includes(first)) {
    const url = request.nextUrl.clone();
    url.pathname = `/${rest.join("/")}`;
    return NextResponse.redirect(url, 307);
  }
  const url = request.nextUrl.clone();
  url.pathname = `/en${pathname === "/" ? "" : pathname}`;
  return NextResponse.rewrite(url);
}

export const config = { matcher: "/((?!api|_next|.*\\..*).*)" };
