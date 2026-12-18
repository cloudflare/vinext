import type { ReactNode } from "react";
import "./layout.css";
import ExternalPackageComponent from "dynamic-css-package";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>
        <ExternalPackageComponent />
        {children}
      </body>
    </html>
  );
}
