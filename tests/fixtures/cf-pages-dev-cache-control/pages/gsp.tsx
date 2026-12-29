export function getStaticProps() {
  return { props: { kind: "gsp" }, revalidate: 60 };
}

export default function Gsp({ kind }: { kind: string }) {
  return <p>{kind}</p>;
}
