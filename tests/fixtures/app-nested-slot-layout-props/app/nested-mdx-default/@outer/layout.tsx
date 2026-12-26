import type { ReactNode } from "react";

export default function NestedMdxDefaultOuterLayout({
  children,
  inner,
}: {
  children: ReactNode;
  inner: ReactNode;
}) {
  return (
    <div id="nested-mdx-default-outer-layout">
      {children}
      {inner}
    </div>
  );
}
