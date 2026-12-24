import localFont from "next/font/local";

const aFont = localFont({ src: "./font-a.woff2", variable: "--font-shared" });

export default function Layout({ children }: { children: React.ReactNode }) {
  return <div className={aFont.className}>{children}</div>;
}
