import { after } from "next/server";

// next.config gives this page `Cache-Control: no-store` (see
// tests/after-build-error.test.ts). Next.js' export doesn't apply config
// headers and awaits the page's after() work before it reads anything else,
// so the failed task still fails the build.
export default function Index() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/page-throws-in-after/no-store"');
  });
  return <div>Page with after()</div>;
}
