// The slot's notFound() rejects the first shell, and the document caught by
// its boundary then fails on this cookies() outside Suspense: the build still
// reports it.
import { cookies } from "next/headers";

export default async function Page() {
  const cookieStore = await cookies();
  return <main>Blocks on cookies() outside Suspense: {cookieStore.size}</main>;
}
