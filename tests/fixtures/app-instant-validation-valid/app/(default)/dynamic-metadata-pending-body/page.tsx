// Not in the Next.js fixture: generateMetadata() reads request data and
// settles, while the body, which opens no hole, waits on an `unstable_cache`
// call that never settles. The metadata's read ends the prerender as dynamic
// once `staticPageGenerationTimeout` passes, instead of holding the build.
import { headers } from "next/headers";
import { unstable_cache } from "next/cache";

export async function generateMetadata() {
  const headerList = await headers();
  return { title: headerList.has("accept") ? "Accepts" : "No accept" };
}

const getNeverValue = unstable_cache(
  () => new Promise<string>(() => {}),
  ["dynamic-metadata-pending-body"],
);

export default async function Page() {
  return <main>{await getNeverValue()}</main>;
}
