// Only `/fallback-false/listed` exists: Next.js throws NoFallbackError for any
// other slug, and the router renders /404 for it.
export function getStaticPaths() {
  return { paths: [{ params: { slug: "listed" } }], fallback: false };
}

export function getStaticProps({ params }: { params: { slug: string } }) {
  return { props: { slug: params.slug } };
}

export default function FallbackFalse({ slug }: { slug: string }) {
  return <p>{slug}</p>;
}
