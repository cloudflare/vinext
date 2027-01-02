// Catching around the access can't complete the shell: as in Next.js, the
// prerender stops at the access, so the build still reports it.
import { connection } from "next/server";

export default async function Page() {
  try {
    await connection();
  } catch {
    return <main>Recovered</main>;
  }
  return <main>Blocks on connection() outside Suspense.</main>;
}
