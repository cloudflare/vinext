// Next.js runs every exported handler with `dynamic = "error"`, so even a
// force-static handler fails the export when it reads request headers.
export const dynamic = "force-static";

export async function GET(request: Request) {
  return new Response(request.headers.get("user-agent") ?? "no user agent");
}
