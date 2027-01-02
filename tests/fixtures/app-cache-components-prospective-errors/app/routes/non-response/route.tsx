let calls = 0;

// Returns an object that isn't a Response on the first call only. Next.js
// checks only the final pass's return, so the route is prerendered and
// nothing is logged.
export async function GET() {
  calls += 1;
  if (calls === 1) return { headers: new Headers() } as unknown as Response;
  return new Response("response of the second call");
}
