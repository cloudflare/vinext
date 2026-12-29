// isPageStatic tests the exports for truthiness (`!!getStaticProps`), so a
// falsy getStaticProps doesn't pair with getStaticPaths. With a custom /500,
// `next build` never renders `_error`, so it passes.
export const getStaticProps = undefined;

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function CustomError() {
  return <p>custom error</p>;
}
