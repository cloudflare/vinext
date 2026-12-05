import type { ReactNode } from "react";

export const metadata = {
  metadataBase: new URL("https://example.com"),
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
