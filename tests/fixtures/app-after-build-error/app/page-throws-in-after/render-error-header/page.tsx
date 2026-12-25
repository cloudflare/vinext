import { after } from "next/server";

// next.config gives this page the build's render-error header name (see
// tests/after-build-error.test.ts). The page rendered, so its failed after()
// task still fails the build.
export default function Index() {
  after(() => {
    throw new Error(
      'My cool error thrown inside after on route "/page-throws-in-after/render-error-header"',
    );
  });
  return <div>Page with after()</div>;
}
