import { NextResponse } from "next/server";

// Lets every other request through: its presence is what changes how
// `next dev` answers a `_next/data` request for /404.
export function middleware(request) {
  // A rewrite to a bare /favicon.ico, which `next dev` answers with an empty
  // 404 before building the 404 page, even with i18n.
  if (
    request.nextUrl.pathname === "/rewrite-to-favicon" ||
    (request.nextUrl.pathname === "/favicon.ico" &&
      request.nextUrl.searchParams.has("rewrite-to-favicon"))
  ) {
    return NextResponse.rewrite(new URL("/favicon.ico", request.url));
  }
  // Response headers that must reach the page's css-global error response.
  if (request.nextUrl.pathname === "/invalid") {
    const response = NextResponse.next();
    response.headers.set("x-from-middleware", "1");
    response.cookies.set("from-middleware", "1");
    return response;
  }
}
