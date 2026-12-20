// getServerSideProps throws, so the server renders pages/_error.tsx.
export async function getServerSideProps() {
  throw new Error("page data failure");
}

export default function Page() {
  return <p>never rendered</p>;
}
