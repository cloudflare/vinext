import type { ReactNode } from "react";

export const metadata = { description: "signal slot layout description" };

export default function SlotLayout({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
