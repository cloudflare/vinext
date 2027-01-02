// A parallel slot's page with `revalidate = 0` and no force-static above it.
// Next.js builds every parallel route's tree and bails out of the prerender
// here, so the route is dynamic and its sibling page's error fails no build.
export const revalidate = 0;

export default function Side(): React.ReactNode {
  return <aside>side</aside>;
}
