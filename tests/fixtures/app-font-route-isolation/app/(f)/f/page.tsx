// Every font here sets `--font-order`. The layout's renders around the page,
// `z-font` is imported before `a-font`, the page's own font loads after the
// modules it imports, and `lazy-font` only once the page renders.
import localFont from "next/font/local";
import nextDynamic from "next/dynamic";
import { zFont } from "./z-font";
import { aFont } from "./a-font";

const pageFont = localFont({ src: "./font-f.woff2", variable: "--font-order" });
const LazyFont = nextDynamic(() => import("./lazy-font"));

export const dynamic = "force-dynamic";

export default function Page() {
  // Imported statically above too, so it still evaluates with the page's
  // static imports.
  void import("./z-font");
  return (
    <div className={`${zFont.variable} ${aFont.variable} ${pageFont.variable}`}>
      <h1>Page F</h1>
      <LazyFont />
    </div>
  );
}
