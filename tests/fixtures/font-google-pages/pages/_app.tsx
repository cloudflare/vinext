import type { AppProps } from "next/app";
import { Geist, Open_Sans } from "next/font/google";
import localFont from "next/font/local";

const localSans = localFont({
  src: [
    {
      path: "./noto-sans-wdth-wght.ttf",
      style: "normal",
    },
  ],
  variable: "--font-local-sans",
});

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

// No metric-adjusted fallback: its preload carries data-next-font="".
const openSans = Open_Sans({
  subsets: ["latin"],
  adjustFontFallback: false,
});

export default function App({ Component, pageProps }: AppProps) {
  return (
    <div className={`${geistSans.variable} ${localSans.variable} ${localSans.className}`}>
      <p className={openSans.className}>No adjusted fallback</p>
      <Component {...pageProps} />
    </div>
  );
}
