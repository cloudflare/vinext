// Ported from Next.js test/e2e/app-dir/cache-components/app/routes/dynamic-url/route.ts
import type { NextRequest } from "next/server";
import { getSentinelValue } from "../../getSentinelValue";

export async function GET(request: NextRequest) {
  const search = request.nextUrl.search;
  return new Response(JSON.stringify({ value: getSentinelValue(), search }));
}
