import { Suspense, type ReactNode } from "react";
import { connection } from "next/server";
import { Controls } from "./controls";
import { RenderCounter } from "./render-counter";

// Ported from Next.js: test/e2e/app-dir/actions-discarded-navigation-revert/app/layout.tsx.
// The stamp only changes when the router refreshes: navigations preserve this
// layout, so a new stamp on the client means a refresh happened.
async function Stamp() {
  await connection();
  return <RenderCounter uuid={crypto.randomUUID()} />;
}

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <section>
      <Suspense fallback={null}>
        <Stamp />
      </Suspense>
      <Controls />
      {children}
    </section>
  );
}
