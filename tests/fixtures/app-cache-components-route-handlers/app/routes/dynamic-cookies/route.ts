// Ported from Next.js test/e2e/app-dir/cache-components/app/routes/dynamic-cookies/route.ts
import { cookies } from "next/headers";
import { getSentinelValue } from "../../getSentinelValue";

export async function GET() {
  const sentinel = (await cookies()).get("x-sentinel");
  return new Response(
    JSON.stringify({ value: getSentinelValue(), type: "cookies", "x-sentinel": sentinel }),
  );
}
