// A config rewrite sends this path to `/api/throws-at-request`, whose error
// must not fail this handler's export.
export const dynamic = "force-static";

export async function GET() {
  return new Response("rewritten-to-throws route handler");
}
