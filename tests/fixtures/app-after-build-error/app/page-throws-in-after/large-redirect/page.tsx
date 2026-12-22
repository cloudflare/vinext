import { after } from "next/server";
import { redirect } from "next/navigation";

// A redirect whose target leaves less room under the HTTP client's 16 KB
// header limit than the encoded task error takes still fails the build with
// the message: the failed task wins over the redirect.
export default function Index() {
  after(() => {
    throw new Error(
      `My cool error thrown inside after on route "/page-throws-in-after/large-redirect" ${"错".repeat(500)}`,
    );
  });
  redirect(`/page-after-succeeds?target=${"x".repeat(13_500)}`);
}
