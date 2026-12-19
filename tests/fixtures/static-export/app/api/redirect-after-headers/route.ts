import { redirect } from "next/navigation";

// Reads request data before it redirects, so Next.js's export writes no body.
export const revalidate = false;

export async function GET(request: Request) {
  if (request.headers.get("x-never-sent") === null) redirect("/");
  return new Response("unreachable");
}
