// @flow
// An exact object type is Flow-only syntax: it doesn't parse as TypeScript,
// so vinext can't read this page's getServerSideProps before Babel runs.
type Props = {| greeting: string |};

export function getServerSideProps(): { props: Props } {
  return { props: { greeting: "Hello" } };
}

export default function Page({ greeting }: Props) {
  return <div id="text">{greeting}</div>;
}
