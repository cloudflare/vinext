let calls = 0;
let saved: string | null = null;

// Makes a fetch with no cache config on its first call, keeps what it got,
// and throws. Next.js leaves that uncached fetch hanging in the prospective
// pass, so a later call never returns its value as static.
export async function GET() {
  calls += 1;
  if (calls === 1) {
    saved = await (await fetch("data:text/plain,fetched")).text();
    throw new Error("BOOM (auto fetch route)");
  }
  return new Response(`saved: ${saved}`);
}
