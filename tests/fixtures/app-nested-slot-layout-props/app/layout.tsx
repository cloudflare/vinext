import type { ReactNode } from "react";

export default function RootLayout({ children, modal }: { children: ReactNode; modal: ReactNode }) {
  return (
    <html>
      <body>
        <div id="children">
          <div>CHILDREN SLOT:</div>
          {children}
        </div>
        <div id="modal">
          <div>MODAL SLOT:</div>
          {modal}
        </div>
      </body>
    </html>
  );
}
