import type { ReactNode } from "react";

export default function Layout({
  children,
  deep,
  specific,
}: {
  children: ReactNode;
  deep: ReactNode;
  specific: ReactNode;
}) {
  return (
    <div>
      {children}
      {deep}
      {specific}
    </div>
  );
}
