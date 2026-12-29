// The slot's notFound() rejects the first shell, and the document caught by
// its boundary then fails on this cookies() outside Suspense. Like Next.js's
// recovery from the HTTP access fallback (`not-found-dynamic-flight` in
// test/e2e/app-dir/cache-components-errors/http-access-fallback-prerender.util.ts),
// the route answers with the error document, and the build doesn't fail it.
import { cookies } from "next/headers";

export default async function Page() {
  const cookieStore = await cookies();
  return <main>Blocks on cookies() outside Suspense: {cookieStore.size}</main>;
}
