// Ranks below both closed routes under `/chain/a/b/c`, so it answers a path
// that both reject.
export async function getServerSideProps({ params }: { params: { all: string[] } }) {
  return { props: { all: params.all } };
}

export default function Page({ all }: { all: string[] }) {
  return <div id="route">pages chain all: [{all.join("|")}]</div>;
}
