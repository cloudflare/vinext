// A custom 404 page with getStaticProps, so a response `_app` ends while it
// renders is sent early.
export async function getStaticProps() {
  return { props: { message: "custom 404" } };
}

export default function NotFoundPage({ message }: { message: string }) {
  return <p>{message}</p>;
}
