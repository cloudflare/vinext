import type { ReactNode } from "react";

export default function NestedMdxDefaultLayout({
  children,
  outer,
}: {
  children: ReactNode;
  outer: ReactNode;
}) {
  return (
    <div id="nested-mdx-default-layout">
      {children}
      {outer}
    </div>
  );
}
