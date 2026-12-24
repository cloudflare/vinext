import type { ReactNode } from "react";
import "../styles/dir2/global.css";
import "../styles/root/imports.css";

export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
