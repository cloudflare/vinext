import localFont from "next/font/local";

// `font-c.bold.woff2` is a byte-identical copy of `font-c.woff2`: a build
// emits one file for both, and the CSS must name the file the preloads name.
const font = localFont({
  src: [
    { path: "./font-c.woff2", weight: "400" },
    { path: "./font-c.bold.woff2", weight: "700" },
  ],
});

export default function Layout({ children }: { children: React.ReactNode }) {
  return <div className={font.className}>{children}</div>;
}
