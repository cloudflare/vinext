// Every font here sets `--font-order`. The layout's renders around the page,
// the page's own font takes the place of its `next/font` import, before
// `z-font`, which is imported before `a-font`, and `lazy-font` loads only once
// the page renders.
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
