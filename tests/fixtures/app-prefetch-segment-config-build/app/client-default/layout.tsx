import type { ReactNode } from "react";

export default function SlotOwnerLayout({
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
