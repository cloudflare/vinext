let calls = 0;
let saved: string | null = null;

// Makes an uncached fetch on its first call, keeps what it got, and throws.
// In Next.js the uncached fetch ends the prospective pass, so the route stays
// dynamic and a later call never returns the saved value as static.
export async function GET() {
  calls += 1;
  if (calls === 1) {
    saved = await (await fetch("data:text/plain,fetched", { cache: "no-store" })).text();
    throw new Error("BOOM (no-store fetch route)");
  }
  return new Response(`saved: ${saved}`);
}
