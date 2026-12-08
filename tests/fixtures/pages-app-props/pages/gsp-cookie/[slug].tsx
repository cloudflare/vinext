// A getStaticProps notFound rendered at request time: the 404 is drawn under
// the custom App, whose getInitialProps sets the cookies (see _app.tsx).
// Coverage: tests/pages-router.test.ts
export function getStaticProps({ params }: { params: { slug: string } }) {
  if (params.slug === "not-found-set-cookie" || params.slug === "not-found-append-cookie") {
    return { notFound: true };
  }
  return { props: { slug: params.slug } };
}

export function getStaticPaths() {
  return { paths: [], fallback: "blocking" };
}

export default function GspCookiePage({ slug }: { slug: string }) {
  return <div id="page-content">{`gsp-cookie ${slug}`}</div>;
}
