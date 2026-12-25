import { after } from "next/server";
import { redirect } from "next/navigation";

// A redirect thrown in after() is a dynamic usage error: Next.js' exportAppPage
// catches `isDynamicUsageError` from executeAfter() and leaves the page
// dynamic, rather than failing the build (export/routes/app-page.ts).
export default function Index() {
  after(() => {
    redirect("/page-after-succeeds");
  });
  return <div>Page whose after() redirects</div>;
}
