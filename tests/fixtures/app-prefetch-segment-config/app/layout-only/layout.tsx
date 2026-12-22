import type { ReactNode } from "react";

export default function LayoutOnlyLayout({
  children,
  slot,
}: {
  children: ReactNode;
  slot: ReactNode;
}) {
  return (
    <div>
      {children}
      {slot}
    </div>
  );
}
