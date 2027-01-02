// A root catch-all that lists only /docs: it rejects every other path, which
// routing then answers with the 404 page.
export async function getStaticPaths() {
  return { paths: [{ params: { slug: ["docs"] } }], fallback: false };
}

export async function getStaticProps() {
  return { props: {} };
}

export default function CatchAll() {
  return <div>Docs.</div>;
}
