// @flow
// What pages/index.js links to once a test retargets it in dev. Like
// real/index.js, it uses an exact object type, which only Babel can parse.
type Props = {| greeting: string |};

export function getServerSideProps(): { props: Props } {
  return { props: { greeting: "Retargeted" } };
}

export default function Page({ greeting }: Props) {
  return <div id="text">{greeting}</div>;
}
