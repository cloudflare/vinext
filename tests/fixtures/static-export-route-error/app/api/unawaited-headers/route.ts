import { headers } from "next/headers";

// Under `dynamic = "error"`, Next.js's headers() throws where it is called,
// so the export fails even though the promise is never awaited.
export const dynamic = "force-static";

export async function GET() {
  void headers();
  return new Response("headers() not awaited");
}
