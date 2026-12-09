import { headers } from "next/headers";

// One-shot control for the Response Store regeneration fixture. A seeded GET
// is stored; every other GET reads the request without a policy, so the
// regeneration of the stored entry isn't cacheable and the store keeps
// serving the entry.
let seedNextGet = false;

export function POST(): Response {
  seedNextGet = true;
  return new Response(null, { status: 204 });
}

export async function GET(): Promise<Response> {
  const seeded = seedNextGet;
  seedNextGet = false;
  if (seeded) {
    return Response.json(
      { renderId: crypto.randomUUID() },
      {
        headers: {
          "Cache-Control": "no-store",
          "Cloudflare-CDN-Cache-Control": "public, max-age=1, stale-while-revalidate=60",
        },
      },
    );
  }
  await headers();
  return Response.json({ renderId: crypto.randomUUID() });
}
