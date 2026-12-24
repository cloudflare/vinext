import { Suspense } from "react";
import { connection } from "next/server";
import { Controls } from "./controls";
import { RenderCounter } from "./render-counter";

// The stamp only changes when the router refreshes: navigations within this
// layout preserve it, so a new stamp on the client means a refresh happened.
async function Stamp() {
  await connection();
  return <RenderCounter uuid={crypto.randomUUID()} />;
}

export default function ActionQueueLayout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <Suspense fallback={null}>
        <Stamp />
      </Suspense>
      <Controls />
      {children}
    </div>
  );
}
