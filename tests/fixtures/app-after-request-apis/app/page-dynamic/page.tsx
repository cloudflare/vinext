// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis/page-dynamic/page.js
import { connection } from "next/server";
import { testRequestAPIs } from "../_lib/record";

export default async function Page() {
  await connection();
  testRequestAPIs("/page-dynamic");
  return <p>page-dynamic</p>;
}
