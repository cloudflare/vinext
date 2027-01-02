let calls = 0;

// Returns no response on the first call only. Next.js checks only the final
// pass's return, so the route is prerendered and nothing is logged.
export async function GET() {
  calls += 1;
  if (calls === 1) return undefined as unknown as Response;
  return new Response("response of the second call");
}
