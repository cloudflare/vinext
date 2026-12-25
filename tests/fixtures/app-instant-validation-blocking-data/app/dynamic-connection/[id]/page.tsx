import { connection } from "next/server";

export function generateStaticParams() {
  return [{ id: "one" }];
}

export default async function Page() {
  await connection();
  return <main>A dynamic route that blocks on connection() outside Suspense.</main>;
}
