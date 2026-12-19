// Next.js disables static generation for an Edge runtime handler, even with
// force-static, so the export leaves it out.
export const runtime = "edge";
export const dynamic = "force-static";

export async function GET() {
  return new Response("edge route handler");
}
