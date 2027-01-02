import { Suspense } from "react";
import { connection } from "next/server";
import { ModuleData } from "./data";
import { SlowModule } from "./slow";

async function RequestData() {
  await connection();
  return <p>request data</p>;
}

// Request data inside <Suspense> leaves the static shell intact, so the build
// waits for the slow module the shell renders.
export default function Page() {
  return (
    <main>
      <SlowModule />
      <Suspense fallback={<p>Loading...</p>}>
        <ModuleData />
        <RequestData />
      </Suspense>
    </main>
  );
}
