import type { ReactNode } from "react";

// /a/foo comes from @left/a/foo. Next.js ranks @right's catch-alls by their
// file path's depth, route groups included, so (g1)/(g2)/[...broad] fills
// @right there before a/[...narrow].
export default function Layout({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <main>
      {left}
      {right}
    </main>
  );
}
