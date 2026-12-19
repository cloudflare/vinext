import { draftMode } from "next/headers";

// Next.js's draftMode().enable() throws DynamicServerError during a build
// prerender, even under force-static, so the export writes nothing for it.
export const dynamic = "force-static";

export async function GET() {
  (await draftMode()).enable();
  return new Response("draft mode enabled");
}
