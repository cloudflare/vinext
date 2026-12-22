"use server";
// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis/server-action/page.js
// and app/request-apis-in-promise/render-after-action/page.tsx.
import { cookies } from "next/headers";
import { testApiInPromisePassedToAfter, testRequestAPIs } from "../_lib/record";

export async function submit() {
  testRequestAPIs("/server-action");
  testApiInPromisePassedToAfter("/server-action connection", "connection");
  // The page runs its own after() test only in the re-render after this action.
  (await cookies()).set("rerender-after-action", "1");
}
