// Reads request data, then throws. In Next.js the read interrupts the
// prerender first, so the route is skipped as dynamic rather than failing
// the build.
import type { NextRequest } from "next/server";

export function GET(request: NextRequest): Response {
  throw new Error(`route handler failed after reading ${request.nextUrl.search}`);
}
