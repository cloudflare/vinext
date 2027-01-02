// force-static from this layout down, so its own `revalidate = 0` doesn't make
// the route dynamic: Next.js bails out of a prerender at `revalidate = 0` only
// without force-static in effect.
export const dynamic = "force-static";
export const revalidate = 0;

export default function Layout({ children }: { children: React.ReactNode }): React.ReactNode {
  return children;
}
