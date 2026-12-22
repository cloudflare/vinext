// getServerSideProps throws, and `_error` throws on this path whenever it is
// given an error, once the notFound /500 hands it to the 404 page.
export default function ErrorLoop() {
  return <div>This page never renders.</div>;
}

export async function getServerSideProps() {
  throw new Error("error page loop");
}
