import type { ReactNode } from "react";

// @team/(h)/a/[...slug] and (g)/a/@team/[...slug] are equally deep app paths
// through the same named slot. Next.js sorts its app paths before ordering
// catch-alls by depth, so (g)/a/@team/[...slug] fills /a/foo and the outer
// catch-all stays out.
export default function Layout({ children, team }: { children: ReactNode; team: ReactNode }) {
  return (
    <main>
      {children}
      {team}
    </main>
  );
}
