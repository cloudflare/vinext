// The slot has no page for this route, so it renders its default alone:
// Next.js's loader tree holds only the default there, and this layout's
// `dynamic = "force-dynamic"` doesn't make the route dynamic.
export const dynamic = "force-dynamic";

export default function SideLayout({ children }: { children: React.ReactNode }): React.ReactNode {
  return children;
}
