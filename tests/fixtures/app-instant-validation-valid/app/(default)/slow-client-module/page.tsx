// Not in the Next.js fixture: request data read inside <Suspense> opens a hole
// while the shell still waits for a slow client module outside it.
import { Suspense } from "react";
import { connection } from "next/server";
import { SlowModule } from "./slow";

async function RequestData() {
  await connection();
  return <p>request data</p>;
}

export default function Page() {
  return (
    <main>
      <SlowModule />
      <Suspense fallback={<p>Loading...</p>}>
        <RequestData />
      </Suspense>
    </main>
  );
}
