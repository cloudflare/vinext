// A custom error page with getServerSideProps. For a data request, Next.js
// keeps its `redirect` and `notFound` answers as data responses, and answers
// its rendered page with the HTML document (pages-handler.ts).
export async function getServerSideProps({ query }) {
  if (query["error-redirect"] !== undefined) {
    return { redirect: { destination: "/", permanent: false } };
  }
  if (query["error-not-found"] !== undefined) return { notFound: true };
  return { props: {} };
}

export default function ErrorPage() {
  return <div>Custom error page.</div>;
}
