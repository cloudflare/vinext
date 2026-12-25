import type { ReactNode } from "react";

// /a/foo comes from @left/a/foo. Next.js only adds a sibling's required
// catch-all to that matcher, not its dynamic or optional catch-all page.
export default function Layout({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <main>
      {left}
      {right}
    </main>
  );
}
