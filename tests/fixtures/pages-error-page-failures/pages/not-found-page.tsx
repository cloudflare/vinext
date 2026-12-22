// getServerSideProps returns notFound, so the server renders pages/_error.tsx
// as this page's 404.
export async function getServerSideProps() {
  return { notFound: true };
}

export default function Page() {
  return <p>never rendered</p>;
}
