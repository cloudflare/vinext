import type { ReactNode } from "react";

export default function Layout({
  catchall,
  dynamic,
  mixed,
  specific,
}: {
  catchall: ReactNode;
  dynamic: ReactNode;
  mixed: ReactNode;
  specific: ReactNode;
}) {
  return (
    <div>
      {catchall}
      {dynamic}
      {mixed}
      {specific}
    </div>
  );
}
