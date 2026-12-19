function getData() {
  return { v: "one" };
}

export function getServerSideProps() {
  return { props: getData() };
}

type Props = ReturnType<typeof getData>;

export default function Page({ v }: Props) {
  return <p data-testid="typed-server-data">{v}</p>;
}
