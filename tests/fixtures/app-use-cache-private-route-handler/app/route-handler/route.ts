// Port of Next.js test/e2e/app-dir/use-cache-private/app/route-handler/route.ts
// (vercel/next.js 40188b5).
import { cacheLife } from "next/cache";
import { cookies, draftMode } from "next/headers";
import type { NextRequest } from "next/server";
import { setTimeout } from "node:timers/promises";

let invocations = 0;

async function getPrivateValue(params: { id: string }) {
  "use cache: private";

  // Setting a stale time doesn't have an effect in a route handler, but a
  // cache function shared with server components may still call it.
  cacheLife({ stale: 1000 });

  invocations++;

  // Simulate I/O latency so the concurrent calls below overlap.
  await setTimeout(200);

  // Reading cookies is allowed inside a private cache, also in a route handler.
  const testCookie = (await cookies()).get("use-cache-private-test");

  return `${params.id}:${testCookie?.value ?? "<empty>"}:${Math.random()}`;
}

export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("id") ?? "default";
  // Not in the Next.js port: lets a test run the calls below in draft mode.
  if (request.nextUrl.searchParams.get("draft") === "1") (await draftMode()).enable();
  const before = invocations;

  try {
    const [concurrentA, concurrentB] = await Promise.all([
      getPrivateValue({ id }),
      getPrivateValue({ id }),
    ]);

    // Puts the call below outside the in-flight window.
    await setTimeout(100);

    const sequential = await getPrivateValue({ id });

    return Response.json({
      concurrentA,
      concurrentB,
      sequential,
      invocations: invocations - before,
    });
  } catch (error) {
    return Response.json({ error: String((error as Error)?.message ?? error) }, { status: 500 });
  }
}
