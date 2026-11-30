import type { ReactNode } from "react";

export default function Layout({
  catchall,
  dynamic,
  specific,
}: {
  catchall: ReactNode;
  dynamic: ReactNode;
  specific: ReactNode;
}) {
  return (
    <div>
      {catchall}
      {dynamic}
      {specific}
    </div>
  );
}
