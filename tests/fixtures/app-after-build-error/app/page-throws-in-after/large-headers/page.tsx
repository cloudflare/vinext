import { after } from "next/server";

export const dynamic = "error";

// A message whose encoded form is several kilobytes, on a response whose own
// headers (set in tests/after-build-error.test.ts) leave less than that under
// the HTTP client's header limit, still fails the build with the message.
export default function Index() {
  after(() => {
    throw new Error(
      `My cool error thrown inside after on route "/page-throws-in-after/large-headers" ${"错".repeat(500)}`,
    );
  });
  return <div>Page with after()</div>;
}
