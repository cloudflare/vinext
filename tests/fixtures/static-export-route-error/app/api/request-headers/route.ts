// Reads request data. Next.js runs every exported handler with
// `dynamic = "error"`, so this fails the export, even with the handler's own
// Cache-Control.
export const revalidate = false;

export async function GET(request: Request) {
  return new Response(request.headers.get("user-agent") ?? "no user agent", {
    headers: { "cache-control": "public, max-age=60" },
  });
}
