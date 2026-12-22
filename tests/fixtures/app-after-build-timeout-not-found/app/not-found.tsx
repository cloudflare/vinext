import { after } from "next/server";

// The 404 page's after() work never settles, so its export runs out of
// staticPageGenerationTimeout. The app has no pages, since every page's
// payload renders this component too.
export default function NotFound() {
  after(() => new Promise<never>(() => {}));
  return <div>Not found with after() that never settles</div>;
}
