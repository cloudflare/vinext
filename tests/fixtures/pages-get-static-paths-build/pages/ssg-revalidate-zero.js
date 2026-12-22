// getStaticProps returning `revalidate: 0`, with getStaticPaths, on a page
// without dynamic segments. `next build` checks the exports in isPageStatic
// (build/utils.ts) before it calls getStaticProps, so it rejects this page
// with "getStaticPaths can only be used with dynamic pages".
export async function getStaticProps() {
  return { props: {}, revalidate: 0 };
}

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Page() {
  return <p>ssg revalidate zero page</p>;
}
