// Not in the Next.js fixture: generateMetadata() reads request data and then
// never settles, while generateViewport(), which the head starts beside it,
// never settles without reading any. The metadata's read ends the prerender
// as dynamic once `staticPageGenerationTimeout` passes, instead of holding the
// build.
import { headers } from "next/headers";

export async function generateMetadata() {
  const headerList = await headers();
  await new Promise<never>(() => {});
  return { title: headerList.has("accept") ? "Accepts" : "No accept" };
}

export async function generateViewport() {
  await new Promise<never>(() => {});
  return { themeColor: "black" };
}

export default function Page() {
  return <main>A static body beside a metadata and a viewport that never settle.</main>;
}
