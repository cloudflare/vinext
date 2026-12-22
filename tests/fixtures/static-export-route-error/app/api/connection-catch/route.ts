import { connection } from "next/server";

// Under `dynamic = "error"`, Next.js's connection() throws before it returns a
// promise, so `.catch()` on the result can't drop the error.
export const dynamic = "force-static";

export async function GET() {
  await connection().catch(() => {});
  return new Response("connection() rejection dropped");
}
