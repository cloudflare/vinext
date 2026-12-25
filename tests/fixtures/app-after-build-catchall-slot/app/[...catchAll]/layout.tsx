// Next.js renders /baz's children slot under this layout, so its
// force-dynamic leaves /baz dynamic and the build never runs the page's
// after() work.
export const dynamic = "force-dynamic";

export default function CatchAllLayout({ children }: { children: React.ReactNode }) {
  return <section>{children}</section>;
}
