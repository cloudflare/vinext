import { redirect } from "next/navigation";

// Reads request data before it redirects, which fails the export under
// Next.js's `dynamic = "error"` before the redirect is reached.
export const revalidate = false;

export async function GET(request: Request) {
  if (request.headers.get("x-never-sent") === null) redirect("/");
  return new Response("unreachable");
}
