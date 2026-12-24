import { Suspense } from "react";
import { after, connection } from "next/server";
import { setTimeout } from "node:timers/promises";

async function LateDynamic() {
  await setTimeout(50);
  await connection();
  return <p>Rendered after the shell</p>;
}

// The dynamic API runs inside a Suspense boundary, after the shell. Next.js
// only digests the DynamicServerError there (create-error-handler.tsx), so its
// export (export/routes/app-page.ts) still awaits executeAfter() before it
// leaves the page dynamic, and the failed task fails the build.
export default function Index() {
  after(() => {
    throw new Error(
      'My cool error thrown inside after on route "/late-dynamic-page-throws-in-after"',
    );
  });
  return (
    <Suspense fallback={<p>Loading</p>}>
      <LateDynamic />
    </Suspense>
  );
}
