// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis-in-promise/route-handler/route.ts
import { testApiInPromisePassedToAfter } from "../_lib/record";

export async function GET(request: Request) {
  const api = new URL(request.url).searchParams.get("api")!;
  testApiInPromisePassedToAfter(`/route-handler-promise ${api}`, api);
  return new Response("route-handler-promise");
}
