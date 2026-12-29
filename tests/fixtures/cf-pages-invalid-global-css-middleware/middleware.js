import { NextResponse } from "next/server";

// Sets a header on every page response, which a failed page keeps.
export function middleware(request) {
  // A rewrite of the request's own /favicon.ico to a bare /favicon.ico, which
  // `next dev` answers with an empty 404 before building the 404 page, even
  // with i18n.
  if (
    request.nextUrl.pathname === "/favicon.ico" &&
    request.nextUrl.searchParams.has("rewrite-to-favicon")
  ) {
    return NextResponse.rewrite(new URL("/favicon.ico", request.url));
  }
  const response = NextResponse.next();
  response.headers.set("x-from-middleware", "1");
  return response;
}
