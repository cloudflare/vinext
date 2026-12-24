// A static Pages Router page whose render throws. The custom 500 page answers
// it, and `next build` fails. Its getStaticProps keeps it prerendered: `_app`
// has getInitialProps, which opts pages without one out of static generation.
export async function getStaticProps(): Promise<{ props: object }> {
  return { props: {} };
}

export default function Page(): React.ReactNode {
  throw new Error("boom from pages render");
}
