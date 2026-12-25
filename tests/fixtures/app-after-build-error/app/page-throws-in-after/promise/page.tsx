// Ported from Next.js: test/e2e/app-dir/next-after-app-static/build-time-error/app/page-throws-in-after/promise/page.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-after-app-static/build-time-error/app/page-throws-in-after/promise/page.tsx
import { after } from "next/server";
import { setTimeout } from "node:timers/promises";

export const dynamic = "error";

export default function Index() {
  const promise = (async () => {
    await setTimeout(500);
    throw new Error('My cool error thrown inside after on route "/page-throws-in-after/promise"');
  })();
  after(promise);
  return <div>Page with after()</div>;
}
