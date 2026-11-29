export async function getStaticPaths() {
  return { paths: [{ params: { id: "listed" } }], fallback: false };
}

export async function getStaticProps({ params }: { params: { id: string } }) {
  return { props: { id: params.id } };
}

export default function Page({ id }: { id: string }) {
  return <div id="route">pages closed page: {id}</div>;
}
