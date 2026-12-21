import type { ReactNode } from "react";
import "./globals.css";
import { Navbar } from "./navbar";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Navbar />
        {children}
      </body>
    </html>
  );
}
