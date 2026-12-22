import { Suspense } from "react";
import { after, connection } from "next/server";
import { setTimeout } from "node:timers/promises";

async function LateDynamic() {
  await setTimeout(50);
  await connection();
  return <p>Rendered after the shell</p>;
}

// Known limitation: the dynamic API runs inside a Suspense boundary. Next.js
// only digests the DynamicServerError there (create-error-handler.tsx), so
// its export (export/routes/app-page.ts) still awaits executeAfter() before it
// leaves the page dynamic. vinext's dynamic APIs set the render dynamic latch
// without throwing, so it can't tell this page from one that used the API in
// its shell, where Next.js skips that wait. It runs the after() work of both
// once the body closes, without waiting for it.
export default function Index() {
  after(() => new Promise<never>(() => {}));
  after(new Promise<never>(() => {}));
  return (
    <Suspense fallback={<p>Loading</p>}>
      <LateDynamic />
    </Suspense>
  );
}
