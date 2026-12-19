import localFont from "next/font/local";

// Both fonts set `--font-mixed`, so with both variable classes applied the
// later call's rule wins the cascade. The first call's options aren't static
// literals (Next.js rejects them), so it stays with vinext's runtime, and so
// does every other call of this module.
const runtimeFont = localFont({
  src: "./font-g.woff2",
  variable: "--font-mixed",
  weight: String(400),
});
const staticFont = localFont({ src: "./font-g.woff2", variable: "--font-mixed" });

export const dynamic = "force-dynamic";

export default function Page() {
  return <h1 className={`${runtimeFont.variable} ${staticFont.variable}`}>Page G</h1>;
}
