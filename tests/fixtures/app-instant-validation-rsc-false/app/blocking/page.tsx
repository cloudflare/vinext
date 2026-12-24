import { connection } from "next/server";

// Request data outside <Suspense>: no static shell.
export default async function Page() {
  await connection();
  return <main>request data</main>;
}
