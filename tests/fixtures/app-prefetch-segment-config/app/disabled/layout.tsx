import type { ReactNode } from "react";

export const prefetch = "force-disabled";

export default function DisabledLayout({ children }: { children: ReactNode }) {
  return (
    <div>
      <p id="disabled-layout">Prefetch disabled layout</p>
      {children}
    </div>
  );
}
