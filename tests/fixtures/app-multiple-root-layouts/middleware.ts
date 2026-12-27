import { NextResponse, type NextRequest } from "next/server";

// Without the pin cookie, / renders the (pin) root layout's /pin page while
// the address bar keeps /.
export function middleware(request: NextRequest) {
  // Used by tests/app-router-dev-server.test.ts: a rejected path's plain-text
  // 404 keeps its status and content type over these.
  if (request.nextUrl.pathname !== "/") {
    return NextResponse.next({
      status: 201,
      headers: { "content-type": "image/png", "x-subresource-mw": "1" },
    });
  }
  if (request.cookies.get("pin")?.value === "9999") return NextResponse.next();
  return NextResponse.rewrite(new URL("/pin", request.url));
}

export const config = { matcher: ["/", "/closed/mw-status", "/closed-data/mw-status"] };
