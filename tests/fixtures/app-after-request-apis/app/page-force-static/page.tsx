// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis/page-force-static/page.js
import { testRequestAPIs } from "../_lib/record";

export const dynamic = "force-static";

export default async function Page() {
  testRequestAPIs("/page-force-static");
  return <p>page-force-static</p>;
}
