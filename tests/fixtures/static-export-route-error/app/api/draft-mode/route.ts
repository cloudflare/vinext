import { draftMode } from "next/headers";

// Next.js runs every exported handler with `dynamic = "error"`, even a
// force-static one, so draftMode().enable() fails the export.
export const dynamic = "force-static";

export async function GET() {
  (await draftMode()).enable();
  return new Response("draft mode enabled");
}
