import type { ReactNode } from "react";

// Ported from Next.js: test/e2e/app-dir/parallel-route-not-found/app/layout.tsx,
// one segment down so the routes share this fixture's root layout.
export default function Layout(props: { children: ReactNode; foo: ReactNode; bar: ReactNode }) {
  return (
    <>
      <div id="children">{props.children}</div>
      {props.foo}
      {props.bar}
    </>
  );
}
