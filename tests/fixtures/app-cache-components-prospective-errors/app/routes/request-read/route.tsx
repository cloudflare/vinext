let calls = 0;
let saved: string | null = null;

// Reads the request on its first call, keeps what it read, and throws. In
// Next.js the read ends the prospective pass, so the route stays dynamic and
// a later call never returns the saved value as static.
export async function GET(request: Request) {
  calls += 1;
  if (calls === 1) {
    saved = request.headers.get("user-agent") ?? "read";
    throw new Error("BOOM (request read route)");
  }
  return new Response(`saved: ${saved}`);
}
