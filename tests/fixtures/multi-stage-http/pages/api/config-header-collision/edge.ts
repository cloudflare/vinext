// next.config.ts sets the same headers for this route. Cache Components
// rejects `runtime = "edge"` on an App Route Handler, so the edge side of the
// collision lives in a Pages API route: Next.js sends both through the same
// edge response path, which appends the handler's headers after config's.
export const config = { runtime: "edge" };

export default function handler() {
  return new Response(null, {
    headers: {
      "X-Config-Collision": "handler",
      "WWW-Authenticate": "Basic realm=handler",
    },
  });
}
