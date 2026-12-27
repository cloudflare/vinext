import type { ReactNode } from "react";

// The slot's page renders below the slot's own layout, still pending when
// loading.tsx's fallback flushes with the shell.
export default async function AsyncPanelLayout({ children }: { children: ReactNode }) {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return <div>{children}</div>;
}
