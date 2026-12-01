import type { NextRequest } from "next/server";

// Middleware pathnames and matchers exclude the basePath, as in Next.js.
export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // The image optimizer fetches its source without the caller's cookies, so
  // this blocks the source and the endpoint answers with an invalid image.
  if (pathname.startsWith("/members%20only/")) {
    return new Response("blocked by middleware", {
      status: 403,
      headers: { "content-type": "text/plain" },
    });
  }

  // The image endpoint passes through middleware before it reads a source.
  if (
    pathname === "/_next/image" &&
    request.nextUrl.searchParams.get("url") === "/image-endpoint-guarded.png"
  ) {
    return new Response("image endpoint blocked by middleware", {
      status: 403,
      headers: { "content-type": "text/plain" },
    });
  }
}

export const config = {
  matcher: ["/_next/image", "/members only/:path*"],
};
