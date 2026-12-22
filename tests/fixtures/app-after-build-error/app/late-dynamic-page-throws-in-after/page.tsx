import { Suspense } from "react";
import { after, connection } from "next/server";
import { setTimeout } from "node:timers/promises";

async function LateDynamic() {
  await setTimeout(50);
  await connection();
  return <p>Rendered after the shell</p>;
}

// The dynamic API runs inside a Suspense boundary, after the shell. The build
// leaves the page dynamic, but its after() work still runs, as it did before
// the build waited for after() work: the failed task is logged and doesn't
// fail the build (see /late-dynamic-page-hangs-in-after for the limitation).
export default function Index() {
  after(() => {
    throw new Error('after() ran on route "/late-dynamic-page-throws-in-after"');
  });
  return (
    <Suspense fallback={<p>Loading</p>}>
      <LateDynamic />
    </Suspense>
  );
}
