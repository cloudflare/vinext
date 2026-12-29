// getStaticPaths without getStaticProps on an edge page. `next build` never
// prerenders an edge page (build/index.ts), so it builds, and only a request
// for the page throws.
export const config = { runtime: "experimental-edge" };

export async function getStaticPaths() {
  throw new Error("getStaticPaths must not be called for /edge/[slug]");
}

export default function Page() {
  return <p>edge page</p>;
}
