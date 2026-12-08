import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// Middleware sets the same cookie the custom App's getInitialProps sets while
// it draws the 404; Next.js sends it once. Matched only with `?mwd`, so the
// fixture's other pages run without middleware.
// Coverage: tests/pages-router.test.ts
export function middleware(request: NextRequest) {
  if (request.nextUrl.searchParams.has("mwd")) {
    const res = NextResponse.next();
    res.cookies.set("d", "1");
    return res;
  }
  return NextResponse.next();
}

export const config = {
  matcher: [
    "/missing-set-cookie",
    "/gsp-cookie/not-found-set-cookie",
    "/gsp-cookie/not-found-append-cookie",
  ],
};
