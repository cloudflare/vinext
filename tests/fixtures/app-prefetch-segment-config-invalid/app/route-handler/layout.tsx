import type { ReactNode } from "react";

// Route handlers inherit no layout config in Next.js, so this layout, which
// no page uses, is never analysed.
export const prefetch = "allow-runtime";

export default function RouteHandlerLayout({ children }: { children: ReactNode }) {
  return <div>{children}</div>;
}
