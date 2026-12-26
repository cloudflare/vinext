import localFont from "next/font/local";

const rootFont = localFont({ src: "./font-root.woff2", variable: "--font-shared" });

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className={rootFont.className}>{children}</body>
    </html>
  );
}
