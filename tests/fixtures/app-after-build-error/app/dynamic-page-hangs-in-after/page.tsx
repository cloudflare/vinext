import { after, connection } from "next/server";

// A dynamic page isn't prerendered: Next.js' prerender stops at its dynamic
// API, before it waits for any after() work, so work that never settles can't
// hold up the build.
export default async function Index() {
  await connection();
  after(() => new Promise<never>(() => {}));
  after(new Promise<never>(() => {}));
  return <div>Dynamic page with after() that never settles</div>;
}
