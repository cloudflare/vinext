// Next.js's prerender leaves a "use cache" entry that expires in under five
// minutes out of the static shell.
import { getShortLivedValue } from "../_lib/short-lived";

export default async function Page() {
  return <main>Blocks on a short-lived cache outside Suspense: {await getShortLivedValue()}</main>;
}
