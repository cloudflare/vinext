import type { ReactNode } from "react";

/**
 * @team/(h)/a/[...slug] and (g)/a/@team/[...slug] are equally deep and pass
 * through the same named slot. Next.js sorts app paths before its stable
 * depth sort, so the /a/foo matcher gets (g)/a/@team/[...slug], not this
 * level's @team catch-all. This level's @team has no default, so strict
 * matching prunes /a/foo; /a/[...slug], which has both, stays. `next build`
 * fails for this level (/tie/a is missing @team), and dev logs that.
 */
export default function TieLayout({ children, team }: { children: ReactNode; team: ReactNode }) {
  return (
    <div id="tie-layout">
      {children}
      {team}
    </div>
  );
}
