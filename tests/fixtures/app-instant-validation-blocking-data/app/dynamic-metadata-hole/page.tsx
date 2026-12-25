// Like Next.js's `dynamic-metadata-error-route` (test/e2e/app-dir/cache-components-errors):
// dynamic metadata beside a body that blocks outside Suspense still fails on
// the body. Here the metadata reads request data.
import { headers } from "next/headers";
import { connection } from "next/server";

export async function generateMetadata() {
  const headerList = await headers();
  return { title: headerList.has("accept") ? "Accepts" : "No accept" };
}

export default async function Page() {
  await connection();
  return <main>Blocks on connection() outside Suspense, beside dynamic metadata.</main>;
}
