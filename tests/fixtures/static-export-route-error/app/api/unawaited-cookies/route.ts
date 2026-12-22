import { cookies } from "next/headers";

// Under `dynamic = "error"`, Next.js's cookies() throws where it is called,
// so the export fails even though the promise is never awaited.
export const dynamic = "force-static";

export async function GET() {
  void cookies();
  return new Response("cookies() not awaited");
}
