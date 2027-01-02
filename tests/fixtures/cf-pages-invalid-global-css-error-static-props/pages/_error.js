// A custom error page with getStaticProps. `next dev` renders it for each
// request, with that request's error, and answers a data request with its
// HTML document (pages-handler.ts).
export async function getStaticProps() {
  return { props: { fromStaticProps: true } };
}

export default function ErrorPage() {
  return <div>Custom error page.</div>;
}
