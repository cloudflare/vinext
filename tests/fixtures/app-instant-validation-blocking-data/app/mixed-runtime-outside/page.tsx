// The uncached data waits inside <Suspense>; the cookies() outside it is what
// blocks the shell, so the build reports runtime data.
import { Suspense } from "react";
import { cookies } from "next/headers";
import { connection } from "next/server";

async function Uncached() {
  await connection();
  return <p>Uncached data</p>;
}

export default async function Page() {
  const cookieStore = await cookies();
  return (
    <main>
      <p>{cookieStore.size} cookies</p>
      <Suspense fallback={<p>Loading...</p>}>
        <Uncached />
      </Suspense>
    </main>
  );
}
