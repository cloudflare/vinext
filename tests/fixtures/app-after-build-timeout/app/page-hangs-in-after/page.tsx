import { after } from "next/server";

// A static page whose after() work never settles. Next.js' export bounds the
// page's export, executeAfter() included, by staticPageGenerationTimeout, so
// the page fails instead of hanging the build.
export default function Index() {
  after(() => new Promise<never>(() => {}));
  return <div>Static page with after() that never settles</div>;
}
