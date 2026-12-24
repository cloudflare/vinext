// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis/route-handler-dynamic/route.js
import { testRequestAPIs } from "../_lib/record";

export const dynamic = "force-dynamic";

export async function GET() {
  testRequestAPIs("/route-handler-dynamic");
  return new Response("route-handler-dynamic");
}
