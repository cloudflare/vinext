import type { ReactNode } from "react";

export default function Layout({
  optional,
  specific,
}: {
  optional: ReactNode;
  specific: ReactNode;
}) {
  return (
    <div>
      {optional}
      {specific}
    </div>
  );
}
