import { headers } from "next/headers";

// One-shot control for the Response Store regeneration fixture. A seeded GET
// is stored; every other GET reads the request without a policy, so the
// regeneration of the stored entry isn't cacheable and the store keeps
// serving the entry. PUT, which the store never looks up, reports how many
// of those request-reading renders have finished, so a test can wait for the
// regeneration rather than for a fixed delay.
let seedNextGet = false;
let requestReadingRenders = 0;

export function POST(): Response {
  seedNextGet = true;
  return new Response(null, { status: 204 });
}

export function PUT(): Response {
  return Response.json({ requestReadingRenders });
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
  requestReadingRenders++;
  return Response.json({ renderId: crypto.randomUUID() });
}
