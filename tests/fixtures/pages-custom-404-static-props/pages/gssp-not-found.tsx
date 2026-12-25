// getServerSideProps returns notFound, so the server renders pages/404.tsx.
export async function getServerSideProps() {
  return { notFound: true };
}

export default function Page() {
  return <p>never rendered</p>;
}
