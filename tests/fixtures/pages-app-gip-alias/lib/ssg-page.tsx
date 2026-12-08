export default function SsgPage() {
  return <p>static props</p>;
}

export async function getStaticProps() {
  return { props: {} };
}
