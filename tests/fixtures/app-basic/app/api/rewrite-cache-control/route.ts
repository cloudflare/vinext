/**
 * Route Handler with its own Cache-Control, also reached through config
 * rewrites (`/rewrite-cache-control/before` and `/rewrite-cache-control/after`).
 * Used by tests/app-router-next-config-dev.test.ts.
 */
export function GET() {
  return Response.json([], { headers: { "Cache-Control": "public, max-age=3600" } });
}
