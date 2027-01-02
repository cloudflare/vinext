// Not in the Next.js fixture: metadata streams, so generateMetadata() reading
// request data doesn't block the shell of a page whose body streams too.
import { Suspense } from "react";
import { headers } from "next/headers";
import { connection } from "next/server";

export async function generateMetadata() {
  const headerList = await headers();
  return { title: headerList.has("accept") ? "Accepts" : "No accept" };
}

async function Uncached() {
  await connection();
  return <p>Uncached data</p>;
}

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p>Loading...</p>}>
        <Uncached />
      </Suspense>
    </main>
  );
}
