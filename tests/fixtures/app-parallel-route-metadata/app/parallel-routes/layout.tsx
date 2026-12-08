import type { ReactNode } from "react";

export default function Layout({
  children,
  bar,
  foo,
}: {
  children: ReactNode;
  bar: ReactNode;
  foo: ReactNode;
}) {
  return (
    <div>
      <div id="nested-children">{children}</div>
      <div id="foo-slot">{foo}</div>
      <div id="bar-slot">{bar}</div>
    </div>
  );
}
