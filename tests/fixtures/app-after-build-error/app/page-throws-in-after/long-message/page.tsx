import { after } from "next/server";

export const dynamic = "error";

// A message far longer than an HTTP header allows still fails the build.
export default function Index() {
  after(() => {
    throw new Error(
      `My cool error thrown inside after on route "/page-throws-in-after/long-message" ${"x".repeat(100_000)}`,
    );
  });
  return <div>Page with after()</div>;
}
