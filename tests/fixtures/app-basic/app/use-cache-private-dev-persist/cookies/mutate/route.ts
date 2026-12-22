import { cookies } from "next/headers";

async function setCookieInPrivateCache() {
  "use cache: private";
  (await cookies()).set("use-cache-private-cookie", "set-in-cache");
  return "set";
}

// Like Next.js, a private cache reads cookies read-only, even in a Route Handler.
export async function GET() {
  try {
    return Response.json({ result: await setCookieInPrivateCache() });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) });
  }
}
