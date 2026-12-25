import { after } from "next/server";

// An error whose digest only starts like a redirect's isn't one: Next.js'
// isRedirectError validates the digest, so the failed task fails the build
// instead of leaving the page dynamic.
export default function Index() {
  after(() => {
    throw Object.assign(
      new Error(
        'My cool error thrown inside after on route "/page-throws-in-after/malformed-redirect-digest"',
      ),
      { digest: "NEXT_REDIRECT;broken" },
    );
  });
  return <div>Page with after()</div>;
}
