import type { ReactNode } from "react";

export default function ModalLayout({
  children,
  aside,
}: {
  children: ReactNode;
  aside: ReactNode;
}) {
  return (
    <div id="modal-root-layout">
      {children}
      <div id="modal-aside">{aside}</div>
    </div>
  );
}
