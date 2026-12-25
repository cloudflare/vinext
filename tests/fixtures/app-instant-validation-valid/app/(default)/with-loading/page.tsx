// Not in the Next.js fixture: loading.js is the page's <Suspense> boundary, so
// the uncached data the page waits on leaves the static shell intact.
import { connection } from "next/server";

export default async function Page() {
  await connection();
  return <main>Uncached data below loading.js</main>;
}
