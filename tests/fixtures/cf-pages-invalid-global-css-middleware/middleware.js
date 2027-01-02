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
  // A status a failed page's 500 replaces, as `next dev` sets it after
  // middleware's (base-server.ts).
  const response = request.nextUrl.searchParams.has("middleware-status")
    ? NextResponse.next({ status: 201 })
    : NextResponse.next();
  response.headers.set("x-from-middleware", "1");
  // A copy of vinext's internal compile-error marker, which must neither keep
  // a page's status nor reach the response.
  if (request.nextUrl.searchParams.has("marker-copy")) {
    response.headers.set("x-vinext-pages-dev-compile-error", "1");
  }
  return response;
}
