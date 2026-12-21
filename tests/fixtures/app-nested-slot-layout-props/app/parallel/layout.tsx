import type { ReactNode } from "react";

export default function Layout({
  foo,
  bar,
  children,
}: {
  foo: ReactNode;
  bar: ReactNode;
  children: ReactNode;
}) {
  return (
    <div id="parallel-layout">
      parallel/layout:
      <div title="@foo">{foo}</div>
      <div title="@bar">{bar}</div>
      <div title="children">{children}</div>
    </div>
  );
}
