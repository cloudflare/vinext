import type { ReactNode } from "react";

// An outer @team catch-all and an inner settings/@team/member page. Next.js
// doesn't add the outer catch-all to /settings/member: the inner page already
// passes through @team, the same named slot (hasMatchedSlots).
export default function Layout({ children, team }: { children: ReactNode; team: ReactNode }) {
  return (
    <main>
      {children}
      {team}
    </main>
  );
}
