// Matched only with this header. The image handler reads the request headers
// after middleware's overrides, so a validator it removes yields no 304.
// Coverage: tests/image-route-source-worker.test.ts
import { NextResponse, type NextRequest } from "next/server";

export function middleware(request: NextRequest) {
  const headers = new Headers(request.headers);
  headers.delete("if-none-match");
  return NextResponse.next({ request: { headers } });
}

export const config = {
  matcher: [
    {
      source: "/_next/image",
      has: [{ type: "header", key: "x-mw-drop-if-none-match" }],
    },
  ],
};
