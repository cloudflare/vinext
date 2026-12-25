// Ported from Next.js test/e2e/app-dir/cache-components/app/routes/task/route.ts
import { getSentinelValue } from "../../getSentinelValue";

export async function GET() {
  await new Promise((r) => setTimeout(r, 10));
  return new Response(JSON.stringify({ value: getSentinelValue(), message: "task" }));
}
