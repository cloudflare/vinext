import { after } from "next/server";

// The legacy NEXT_NOT_FOUND digest isn't an access fallback: Next.js'
// isHTTPAccessFallbackError accepts only NEXT_HTTP_ERROR_FALLBACK;<401|403|404>,
// so the failed task fails the build instead of leaving the page dynamic.
export default function Index() {
  after(() => {
    throw Object.assign(
      new Error(
        'My cool error thrown inside after on route "/page-throws-in-after/legacy-not-found-digest"',
      ),
      { digest: "NEXT_NOT_FOUND" },
    );
  });
  return <div>Page with after()</div>;
}
