import { after } from "next/server";

// Next.js' isHTTPAccessFallbackError allows only 401, 403 and 404, so this
// failed task fails the build instead of leaving the page dynamic.
export default function Index() {
  after(() => {
    throw Object.assign(
      new Error(
        'My cool error thrown inside after on route "/page-throws-in-after/malformed-fallback-digest"',
      ),
      { digest: "NEXT_HTTP_ERROR_FALLBACK;500" },
    );
  });
  return <div>Page with after()</div>;
}
