// Used by Vitest: multi-stage-http-edge.test.ts
// next.config.ts sets the same headers for this route. As in Next.js, an edge
// Route Handler's own value is appended after config's.
export const runtime = "edge";

export function GET() {
  return new Response(null, {
    headers: {
      "X-Config-Collision": "handler",
      "WWW-Authenticate": "Basic realm=handler",
      // A sentinel multi-stage-http-edge.test.ts looks for in built chunks.
      "X-Route-Module": "multi-stage-http-edge:edge-route-module",
    },
  });
}
