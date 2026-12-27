import type { ReactNode } from "react";
import { EnvScript } from "cjs-next-components";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <EnvScript env={{ PUBLIC_VALUE: "from-server" }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
