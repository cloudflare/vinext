import localFont from "next/font/local";

const layoutLazyFont = localFont({ src: "./font-f.woff2", variable: "--font-order" });

export default function LayoutLazyFont() {
  return <p className={layoutLazyFont.variable}>Layout lazy F</p>;
}
