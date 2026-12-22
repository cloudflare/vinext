import { unstable_noStore } from "next/cache";
import { cookies, draftMode, headers } from "next/headers";
import { connection } from "next/server";

// Under Next.js's `dynamic = "error"` for exported handlers, unstable_noStore(),
// a no-store fetch, connection(), headers(), cookies() and draftMode().enable()
// throw where they are called, so a handler can catch them, even
// synchronously, and still be written.
export const revalidate = false;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function GET() {
  const caught: string[] = [];
  try {
    unstable_noStore();
  } catch (error) {
    caught.push(messageOf(error));
  }
  try {
    // Never sent: the no-store fetch throws before its request.
    await fetch("http://127.0.0.1:9/caught-no-store", { cache: "no-store" });
  } catch (error) {
    caught.push(messageOf(error));
  }
  try {
    await connection();
  } catch (error) {
    caught.push(messageOf(error));
  }
  try {
    void headers();
  } catch (error) {
    caught.push(messageOf(error));
  }
  try {
    void cookies();
  } catch (error) {
    caught.push(messageOf(error));
  }
  try {
    (await draftMode()).enable();
  } catch (error) {
    caught.push(messageOf(error));
  }
  return new Response(caught.join("\n"));
}
