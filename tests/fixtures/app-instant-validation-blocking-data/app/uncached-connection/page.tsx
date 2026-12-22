import { connection } from "next/server";

export default async function Page() {
  await connection();
  return <main>Blocks on connection() outside Suspense.</main>;
}
