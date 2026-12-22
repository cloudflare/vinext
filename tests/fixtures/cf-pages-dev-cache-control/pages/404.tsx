// A custom 404 page with getStaticProps.
export async function getStaticProps() {
  return { props: { message: "custom 404" } };
}

export default function NotFoundPage({ message }: { message: string }) {
  return <p>{message}</p>;
}
