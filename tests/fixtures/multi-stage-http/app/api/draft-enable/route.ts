import { draftMode } from "next/headers";
import { connection } from "next/server";

// Cache Components rejects `dynamic = "force-dynamic"`; `connection()` keeps
// the handler out of the build's prerender instead.
export async function GET(): Promise<Response> {
  await connection();
  (await draftMode()).enable();
  return Response.json({ enabled: true });
}
