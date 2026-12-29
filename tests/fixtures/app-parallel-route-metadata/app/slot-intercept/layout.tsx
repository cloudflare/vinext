import type { ReactNode } from "react";

export default function Layout({
  children,
  modal,
  side,
}: {
  children: ReactNode;
  modal: ReactNode;
  side: ReactNode;
}) {
  return (
    <>
      {children}
      {modal}
      {side}
    </>
  );
}
