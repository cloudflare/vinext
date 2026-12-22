// public/api/public-collision has the same path. Next.js's export leaves that
// file out and writes this handler's body there.
export const dynamic = "force-static";

export function GET() {
  return new Response("handler body");
}
