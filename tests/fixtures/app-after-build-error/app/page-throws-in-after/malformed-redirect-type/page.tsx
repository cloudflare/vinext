import { after } from "next/server";

// A canonical, semicolon-terminated redirect digest with an empty type isn't a
// redirect: Next.js' isRedirectError requires its type to be push or replace,
// so the failed task fails the build instead of leaving the page dynamic.
// (vinext's own redirect() leaves the type empty only in its encoded form,
// which never ends with a semicolon.)
export default function Index() {
  after(() => {
    throw Object.assign(
      new Error(
        'My cool error thrown inside after on route "/page-throws-in-after/malformed-redirect-type"',
      ),
      { digest: "NEXT_REDIRECT;;/target;307;" },
    );
  });
  return <div>Page with after()</div>;
}
