// getStaticPaths without getStaticProps on an edge page, under
// `fallback: false`. Next.js never reads draft mode on the edge runtime
// (route-module.ts), so an unlisted path 404s even with a preview cookie.
export const config = { runtime: "experimental-edge" };

export async function getStaticPaths() {
  return { paths: ["/edge-no-props/listed"], fallback: false };
}

export default function Page() {
  return <p>edge page without getStaticProps</p>;
}
