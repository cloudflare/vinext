// A handler at a file-looking path: with trailingSlash, the router redirects
// `/api/data.json/` to `/api/data.json`, so the export requests it unslashed.
export const dynamic = "force-static";

export async function GET() {
  return Response.json({ file: true });
}
