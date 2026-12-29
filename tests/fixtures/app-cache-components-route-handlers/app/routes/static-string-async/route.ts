// Ported from Next.js test/e2e/app-dir/cache-components/app/routes/static-string-async/route.ts
import { getSentinelValue } from "../../getSentinelValue";

export async function GET() {
  return new Response(JSON.stringify({ value: getSentinelValue(), message: "string response" }));
}
