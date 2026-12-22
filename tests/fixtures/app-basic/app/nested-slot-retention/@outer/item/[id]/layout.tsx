import type { ReactNode } from "react";

export default function NestedRetentionItemLayout({
  children,
  detail,
}: {
  children: ReactNode;
  detail: ReactNode;
}) {
  return (
    <div>
      <div id="nested-retention-item-children">{children}</div>
      <div id="nested-retention-detail">{detail}</div>
    </div>
  );
}
