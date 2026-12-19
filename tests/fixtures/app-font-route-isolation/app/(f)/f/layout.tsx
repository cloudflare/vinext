import localFont from "next/font/local";

const layoutFont = localFont({ src: "./font-f.woff2", variable: "--font-order" });

export default function Layout({ children }: { children: React.ReactNode }) {
  return <div className={layoutFont.variable}>{children}</div>;
}
