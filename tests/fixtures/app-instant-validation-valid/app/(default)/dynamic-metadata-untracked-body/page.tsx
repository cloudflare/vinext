// Not in the Next.js fixture: generateMetadata() reads request data and
// settles, while the body, which opens no hole, waits on a promise the
// validation doesn't track (like a database call) that never settles. The
// metadata's read ends the prerender as dynamic once
// `staticPageGenerationTimeout` passes, instead of holding the build.
import { headers } from "next/headers";

export async function generateMetadata() {
  const headerList = await headers();
  return { title: headerList.has("accept") ? "Accepts" : "No accept" };
}

const neverValue = new Promise<string>(() => {});

export default async function Page() {
  return <main>{await neverValue}</main>;
}
