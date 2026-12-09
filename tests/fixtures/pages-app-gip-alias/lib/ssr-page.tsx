export default function SsrPage() {
  return <p>server-side props</p>;
}

export async function getServerSideProps() {
  return { props: {} };
}
