// Outranks `app/[x]/[y]/[z]`, so it answers a path `gen/[a]/[b]` rejects,
// including the one that App route lists.
export async function getStaticPaths() {
  return { paths: [], fallback: "blocking" };
}

export async function getStaticProps({ params }: { params: { rest: string[] } }) {
  return { props: { rest: params.rest } };
}

export default function Page({ rest }: { rest: string[] }) {
  return <div id="route">gen rest: [{rest.join("|")}]</div>;
}
