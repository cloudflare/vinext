import type { ReactNode } from "react";

// The page below sets no runtime of its own: it inherits this one.
export const runtime = "edge";

export default function EdgeLayout({ children }: { children: ReactNode }) {
  return children;
}
