// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis/page-dynamic/page.js
import { connection } from "next/server";
import { testRequestAPIs, testRequestAPIsCalledSync } from "../_lib/record";

export default async function Page() {
  await connection();
  testRequestAPIs("/page-dynamic");
  testRequestAPIsCalledSync("/page-dynamic sync");
  return <p>page-dynamic</p>;
}
