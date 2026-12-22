import type { ReactNode } from "react";

export default function DynamicSlotLayout({
  children,
  team,
}: {
  children: ReactNode;
  team: ReactNode;
}) {
  return (
    <div>
      {children}
      {team}
    </div>
  );
}
