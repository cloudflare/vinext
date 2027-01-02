import type { ReactNode } from "react";

// Only named slots: /named-catchall/foo comes from @specific/foo, and the
// @catchall catch-all covers it too, so both slots render there.
export default function NamedCatchallLayout({
  catchall,
  specific,
}: {
  catchall: ReactNode;
  specific: ReactNode;
}) {
  return (
    <div id="named-catchall-layout">
      {catchall}
      {specific}
    </div>
  );
}
