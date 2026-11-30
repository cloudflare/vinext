import type { ReactNode } from "react";

export default function Layout({
  catchall,
  specific,
}: {
  catchall: ReactNode;
  specific: ReactNode;
}) {
  return (
    <div>
      {catchall}
      {specific}
    </div>
  );
}
