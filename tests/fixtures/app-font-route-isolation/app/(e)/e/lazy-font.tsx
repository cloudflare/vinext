import localFont from "next/font/local";

const font = localFont({ src: "./font-e.woff2" });

export default function LazyFont({ children }: { children: React.ReactNode }) {
  return <div className={font.className}>{children}</div>;
}
