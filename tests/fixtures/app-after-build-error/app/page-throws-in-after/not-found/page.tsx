import { after } from "next/server";
import { notFound } from "next/navigation";

// Next.js' export awaits the page's after() work before it reads the render's
// status, so the failed task fails the build although the page answers 404.
export default function Index() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/page-throws-in-after/not-found"');
  });
  notFound();
}
