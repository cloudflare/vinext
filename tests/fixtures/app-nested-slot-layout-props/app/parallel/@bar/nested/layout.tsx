import type { ReactNode } from "react";

export default function Layout({
  a,
  b,
  children,
}: {
  a: ReactNode;
  b: ReactNode;
  children: ReactNode;
}) {
  return (
    <div>
      parallel/@bar/nested/layout
      <div title="@a">{a}</div>
      <div title="@b">{b}</div>
      <div title="children">{children}</div>
    </div>
  );
}
