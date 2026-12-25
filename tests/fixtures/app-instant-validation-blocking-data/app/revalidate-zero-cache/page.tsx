// Next.js's prerender leaves a "use cache" entry with revalidate 0 out of the
// static shell.
import { cacheLife } from "next/cache";

async function getUncachedValue() {
  "use cache";
  cacheLife({ revalidate: 0 });
  return "revalidate 0 value";
}

export default async function Page() {
  return <main>Blocks on a revalidate 0 cache outside Suspense: {await getUncachedValue()}</main>;
}
