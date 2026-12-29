import localFont from "next/font/local";

const lazyFont = localFont({ src: "./font-f.woff2", variable: "--font-order" });

export default function LazyFont() {
  return <p className={lazyFont.variable}>Lazy F</p>;
}
