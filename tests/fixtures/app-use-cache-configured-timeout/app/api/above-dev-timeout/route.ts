// A route handler's `"use cache"` fill has no timeout: like Next.js, which arms
// the dev timeout only on page renders (request stores with a `cacheSignal`),
// this 6s fill completes in dev, above the configured `useCacheTimeout` (4s).
// It is a POST handler, so a build never prerenders it.
async function getCachedData(): Promise<string> {
  "use cache";

  await new Promise((resolve) => setTimeout(resolve, 6_000));

  return "cached";
}

export async function POST() {
  return Response.json({ result: await getCachedData() });
}
