// The slot has no page for this route, so it renders its default alone:
// Next.js's loader tree holds only the default there, and this layout's
// `revalidate = 0` doesn't make the route dynamic.
export const revalidate = 0;

export default function SideLayout({ children }: { children: React.ReactNode }): React.ReactNode {
  return children;
}
