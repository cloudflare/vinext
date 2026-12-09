// Ported from Next.js: test/e2e/app-dir/use-cache-private/app/route-handler/route.ts
// (issue #2924: "use cache: private" is available in Route Handlers).
import { cacheLife } from "next/cache";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function getPrivateValue(params: { id: string }) {
  "use cache: private";

  // A stale time has no effect in a route handler, but a cache function shared
  // with server components may set one, so cacheLife() stays allowed.
  cacheLife({ stale: 1000 });

  // Simulate I/O latency so the concurrent calls below overlap.
  await delay(200);

  // Reading cookies is allowed inside a private cache, also in a route handler.
  const testCookie = (await cookies()).get("use-cache-private-test");

  return `${params.id}:${testCookie?.value ?? "<empty>"}:${Math.random()}`;
}

export async function GET(request: NextRequest) {
  // Each test passes its own `id`, so its own cache key: the entry dev persists
  // for one test is never served to another.
  const id = request.nextUrl.searchParams.get("id") ?? "default";

  // Fresh object literals, so React.cache misses on reference equality and the
  // lookup falls through to the serialized cache key.
  const [concurrentA, concurrentB] = await Promise.all([
    getPrivateValue({ id }),
    getPrivateValue({ id }),
  ]);

  // Past the in-flight window: reuse depends on the completed entry the
  // request retains, not on joining a pending fill.
  await delay(100);

  const sequential = await getPrivateValue({ id });

  return Response.json({ concurrentA, concurrentB, sequential });
}
