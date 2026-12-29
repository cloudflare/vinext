import type { ReactNode } from "react";

export default function SharedDefaultLayout({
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
