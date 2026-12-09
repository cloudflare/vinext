import type { ReactNode } from "react";

export default function Layout({ bar, foo }: { bar: ReactNode; foo: ReactNode }) {
  return (
    <main>
      <div id="bar-slot">{bar}</div>
      <div id="foo-slot">{foo}</div>
    </main>
  );
}
