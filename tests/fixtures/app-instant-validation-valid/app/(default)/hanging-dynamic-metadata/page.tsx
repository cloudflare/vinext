// Not in the Next.js fixture: generateMetadata() reads request data, then
// waits on work that never settles, beside a fully static body. Like Next.js's
// hanging `headers()`, the read ends the metadata's work, and the build
// doesn't wait for it: the route is dynamic.
import { headers } from "next/headers";

export async function generateMetadata() {
  const headerList = await headers();
  await new Promise<never>(() => {});
  return { title: headerList.has("accept") ? "Accepts" : "No accept" };
}

export default function Page() {
  return <main>A static body beside metadata that never settles.</main>;
}
