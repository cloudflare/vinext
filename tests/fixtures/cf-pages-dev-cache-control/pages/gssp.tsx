export function getServerSideProps() {
  return { props: { kind: "gssp" } };
}

export default function Gssp({ kind }: { kind: string }) {
  return <p>{kind}</p>;
}
