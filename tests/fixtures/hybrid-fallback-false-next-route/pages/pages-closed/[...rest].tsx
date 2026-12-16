export async function getStaticPaths() {
  // `[id]` rejects this one-segment path, so it is reached only past it.
  return { paths: [{ params: { rest: ["rest-listed"] } }], fallback: "blocking" };
}

export async function getStaticProps({ params }: { params: { rest: string[] } }) {
  return { props: { rest: params.rest } };
}

export default function Page({ rest }: { rest: string[] }) {
  return <div id="route">pages closed rest: [{rest.join("|")}]</div>;
}
