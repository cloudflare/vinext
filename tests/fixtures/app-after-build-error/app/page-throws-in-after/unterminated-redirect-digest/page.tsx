import { after } from "next/server";

// A status-bearing redirect digest without Next.js' trailing delimiter isn't a
// redirect: Next.js' isRedirectError reads the status from the second-to-last
// field, here the target. vinext's own redirect digest has that form too, but
// it counts only on an error vinext's redirect() threw, so this failed task
// fails the build instead of leaving the page dynamic.
export default function Index() {
  after(() => {
    throw Object.assign(
      new Error(
        'My cool error thrown inside after on route "/page-throws-in-after/unterminated-redirect-digest"',
      ),
      { digest: "NEXT_REDIRECT;push;/target;307" },
    );
  });
  return <div>Page with after()</div>;
}
