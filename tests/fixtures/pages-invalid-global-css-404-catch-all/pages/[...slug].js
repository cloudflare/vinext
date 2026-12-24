// A root catch-all that lists only /docs: every other path, /favicon.ico
// among them, is a `fallback: false` miss.
export function getStaticPaths() {
  return { paths: [{ params: { slug: ["docs"] } }], fallback: false };
}

export function getStaticProps({ params }) {
  return { props: { slug: params.slug } };
}

export default function Page({ slug }) {
  return <div>Page {slug.join("/")}</div>;
}
