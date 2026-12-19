// Reads request data, so Next.js's export writes no body for it, even with
// the handler's own Cache-Control.
export const revalidate = false;

export async function GET(request: Request) {
  return new Response(request.headers.get("user-agent") ?? "no user agent", {
    headers: { "cache-control": "public, max-age=60" },
  });
}
