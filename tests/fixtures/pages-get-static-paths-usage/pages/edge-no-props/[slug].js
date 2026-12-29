// getStaticPaths without getStaticProps on an edge page, under
// `fallback: false`. Next.js's edge SSR template passes neither data method to
// the render (build/templates/edge-ssr.ts), so it never throws the usage error.
export const config = { runtime: "experimental-edge" };

export async function getStaticPaths() {
  return { paths: ["/edge-no-props/listed"], fallback: false };
}

export default function Page() {
  return <p>edge page without getStaticProps</p>;
}
