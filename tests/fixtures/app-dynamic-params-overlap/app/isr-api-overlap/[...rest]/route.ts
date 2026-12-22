// Cached Route Handler reached past the closed one next to it. Under
// `skipTrailingSlashRedirect` (next.config.mjs), `/path/` and `/path` are
// requests of their own, each with its own cache entry.
export const revalidate = 60;

export async function GET() {
  return Response.json({ route: "catch-all", renderId: crypto.randomUUID() });
}
