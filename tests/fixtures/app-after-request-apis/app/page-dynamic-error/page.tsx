// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis/page-dynamic-error/page.js
import { testRequestAPIs } from "../_lib/record";

export const dynamic = "error";

export default async function Page() {
  testRequestAPIs("/page-dynamic-error");
  return <p>page-dynamic-error</p>;
}
