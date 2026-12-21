import { Suspense } from "react";
import { after, connection } from "next/server";
import { setTimeout } from "node:timers/promises";

async function LateDynamic() {
  await setTimeout(50);
  await connection();
  return <p>Rendered after the shell</p>;
}

// The dynamic API runs in a branch that streams after the shell. Next.js'
// prerender waits for the whole render, so it still stops at that API before
// it waits for any after() work, and work that never settles can't hold up
// the build.
export default function Index() {
  after(() => new Promise<never>(() => {}));
  after(new Promise<never>(() => {}));
  return (
    <Suspense fallback={<p>Loading</p>}>
      <LateDynamic />
    </Suspense>
  );
}
