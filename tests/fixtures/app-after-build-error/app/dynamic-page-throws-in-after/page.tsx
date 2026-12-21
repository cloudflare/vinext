import { connection } from "next/server";
import { after } from "next/server";

// A dynamic page isn't prerendered: Next.js' prerender stops at its dynamic
// API, before its after() work runs, so the failing task can't fail the build.
export default async function Index() {
  await connection();
  after(() => {
    throw new Error('My cool error thrown inside after on route "/dynamic-page-throws-in-after"');
  });
  return <div>Dynamic page with after()</div>;
}
