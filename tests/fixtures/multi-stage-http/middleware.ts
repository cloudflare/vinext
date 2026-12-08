import { NextResponse, type NextRequest } from "next/server";

export function middleware(request: NextRequest) {
  // Middleware sets a status, then the route calls redirect(). The redirect's
  // own 307 wins, as in Next.js.
  if (request.nextUrl.pathname === "/status-redirect-page") {
    return NextResponse.rewrite(new URL("/app-stage/status-redirect", request.url), {
      status: 404,
    });
  }
  if (request.nextUrl.pathname === "/status-redirect-route") {
    return NextResponse.rewrite(new URL("/api/status-redirect", request.url), { status: 404 });
  }
  const aliasMatch = request.nextUrl.pathname.match(/^\/alias-(.+)$/);
  const response = aliasMatch
    ? NextResponse.rewrite(new URL(`/${aliasMatch[1]}`, request.url))
    : NextResponse.next();
  if (request.nextUrl.pathname === "/stage-asset.txt") {
    response.headers.set("content-encoding", "gzip");
    response.headers.set("content-length", "999");
    response.headers.set("content-type", "application/wrong");
    response.headers.set("transfer-encoding", "chunked");
  }
  response.headers.set(
    "x-http-stage-visitor",
    request.headers.get("x-test-visitor") ?? "anonymous",
  );
  if (request.nextUrl.pathname === "/api/auth-challenge") {
    response.headers.set("WWW-Authenticate", 'Basic realm="middleware"');
    response.headers.set("Proxy-Authenticate", 'Basic realm="middleware"');
    response.headers.set("x-auth-source", "middleware");
  }
  // Sliding-session refresh: re-issue the session cookie with a renewed
  // expiry. The route handler's logout/rotation cookie must still win.
  const session = request.cookies.get("session");
  if (
    (request.nextUrl.pathname === "/api/session-refresh" ||
      request.nextUrl.pathname === "/api/session-logout") &&
    session
  ) {
    response.cookies.set("session", session.value, { path: "/", httpOnly: true, maxAge: 600 });
  }
  // The Node Pages API handler's own headers must replace these, and the edge
  // handler's must follow them, as in Next.js.
  if (
    request.nextUrl.pathname === "/api/middleware-header-precedence" ||
    request.nextUrl.pathname === "/api/middleware-header-precedence-edge"
  ) {
    response.headers.set("WWW-Authenticate", 'Basic realm="middleware"');
    response.headers.set("Proxy-Authenticate", 'Basic realm="middleware"');
    response.headers.set("Cache-Control", "private, max-age=7");
    response.headers.set("x-header-precedence", "middleware");
    response.cookies.set("middleware-cookie", "1", { path: "/" });
  }
  return response;
}
