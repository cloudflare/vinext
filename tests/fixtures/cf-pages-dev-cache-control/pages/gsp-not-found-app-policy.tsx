// `_app.getInitialProps` replaces the next.config Cache-Control on this page's
// response before its getStaticProps returns notFound.
export function getStaticProps() {
  return { notFound: true, revalidate: 30 };
}

export default function GspNotFoundAppPolicy() {
  return null;
}
