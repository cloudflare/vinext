// Reads request data, so it stays dynamic, and sends the build-internal
// prerender marker itself: the build must not take it for a stored response.
import { cookies } from "next/headers";
import { getSentinelValue } from "../../getSentinelValue";

export async function GET() {
  await cookies();
  return new Response(JSON.stringify({ value: getSentinelValue() }), {
    headers: {
      "x-vinext-prerender-route-handler": JSON.stringify({ headers: {}, status: 200, tags: [] }),
    },
  });
}
