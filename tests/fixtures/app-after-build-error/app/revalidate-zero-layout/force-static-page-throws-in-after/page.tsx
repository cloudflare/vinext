// `force-static` below a layout's `revalidate = 0`: Next.js' createComponentTree
// visits the layout first, before this page sets force-static, and throws
// DynamicServerError there, so this page's after() work never runs.
import { after } from "next/server";

export const dynamic = "force-static";

export default function Page() {
  after(() => {
    throw new Error(
      'after() on route "/revalidate-zero-layout/force-static-page-throws-in-after" must not run',
    );
  });
  return <div>force-static page below revalidate = 0 with after()</div>;
}
