// The Pages Router 404 page, prerendered as the 404 document. Its render
// throws, and `next build` fails. Its getStaticProps keeps it prerendered:
// `_app` has getInitialProps, which opts a 404 page without one out of static
// generation.
export async function getStaticProps(): Promise<{ props: object }> {
  return { props: {} };
}

export default function Custom404(): React.ReactNode {
  throw new Error("boom from pages 404 render");
}
