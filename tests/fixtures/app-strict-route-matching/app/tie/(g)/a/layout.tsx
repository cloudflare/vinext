import type { ReactNode } from "react";

export default function TieALayout({
  children,
  team,
  left,
}: {
  children: ReactNode;
  team: ReactNode;
  left: ReactNode;
}) {
  return (
    <section>
      {children}
      {team}
      {left}
    </section>
  );
}
