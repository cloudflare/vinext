// The runtime data waits inside <Suspense>; the connection() outside it
// blocks the shell. With both kinds open, the build reports Next.js's message
// for when it can't pinpoint which one.
import { Suspense } from "react";
import { cookies } from "next/headers";
import { connection } from "next/server";

async function Runtime() {
  const cookieStore = await cookies();
  return <p>{cookieStore.size} cookies</p>;
}

async function Uncached() {
  await connection();
  return <p>Uncached data</p>;
}

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p>Loading...</p>}>
        <Runtime />
      </Suspense>
      <Uncached />
    </main>
  );
}
