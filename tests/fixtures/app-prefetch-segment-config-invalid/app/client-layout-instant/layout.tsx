"use client";

import type { ReactNode } from "react";

export const instant = false;

export default function ClientLayout({ children }: { children: ReactNode }) {
  return <div>{children}</div>;
}
