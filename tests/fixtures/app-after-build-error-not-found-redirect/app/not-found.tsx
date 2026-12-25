import { after } from "next/server";
import { redirect } from "next/navigation";

// Next.js awaits the 404 page's after() work before it looks at the render's
// status, so a failed task fails the build even when the page redirects. The
// app has no pages, since every page's payload renders this component too.
export default function NotFound() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/_not-found" before a redirect');
  });
  redirect("/target");
}
