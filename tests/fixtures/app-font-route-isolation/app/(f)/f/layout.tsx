import localFont from "next/font/local";
import nextDynamic from "next/dynamic";

const layoutFont = localFont({ src: "./font-f.woff2", variable: "--font-order" });
// Loaded as the layout renders, after every route module loaded: after the
// page's own font, before the page's `next/dynamic` component.
const LayoutLazyFont = nextDynamic(() => import("./layout-lazy-font"));

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div className={layoutFont.variable}>
      <LayoutLazyFont />
      {children}
    </div>
  );
}
