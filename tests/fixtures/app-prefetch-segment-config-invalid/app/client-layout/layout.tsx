"use client";

import type { ReactNode } from "react";

export const prefetch = "force-disabled";

export default function ClientLayout({ children }: { children: ReactNode }) {
  return <div>{children}</div>;
}
