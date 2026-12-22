// getStaticPaths without getStaticProps on a getInitialProps page. `next build`
// doesn't prerender it (build/index.ts staticPages), so it builds, and only a
// request for the page throws.
export async function getStaticPaths() {
  throw new Error("getStaticPaths must not be called for /initial-props/[slug]");
}

export default function Page() {
  return <p>initial props page</p>;
}

Page.getInitialProps = () => ({});
