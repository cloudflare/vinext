// A valid dynamic SSG page next to the broken one: its paths must still be
// prerendered.
export async function getStaticPaths() {
  return { paths: [{ params: { slug: "a" } }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { slug: params.slug } };
}

export default function Page({ slug }) {
  return <p>ok {slug}</p>;
}
