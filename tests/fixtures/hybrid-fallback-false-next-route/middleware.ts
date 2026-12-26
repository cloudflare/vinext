import { NextResponse, type NextRequest } from "next/server";

export function middleware(request: NextRequest) {
  // A rewrite to the Pages /404 page whose status and content type yield to
  // the plain-text 404 a subresource request gets there.
  if (request.nextUrl.pathname === "/subresource-404/mw-rewrite-404.png") {
    return NextResponse.rewrite(new URL("/404", request.url), {
      status: 201,
      headers: { "content-type": "image/png", "x-subresource-mw": "1" },
    });
  }
  const response = NextResponse.next();
  response.headers.set("x-fixture-middleware", "1");
  response.headers.append("set-cookie", "mw=1; Path=/");
  return response;
}

export const config = { matcher: ["/closed/:path*", "/subresource-404/:path*"] };
