import type { ReactNode } from "react";

export const dynamic = "force-dynamic";

export default function Layout({ children, slot }: { children: ReactNode; slot: ReactNode }) {
  return (
    <>
      {children}
      {slot}
    </>
  );
}
