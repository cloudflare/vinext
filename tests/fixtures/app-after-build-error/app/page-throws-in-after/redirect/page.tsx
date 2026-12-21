import { after } from "next/server";
import { redirect } from "next/navigation";

// Next.js' export awaits the page's after() work before it reads the render's
// status, so the failed task fails the build although the page redirects.
export default function Index() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/page-throws-in-after/redirect"');
  });
  redirect("/page-after-succeeds");
}
