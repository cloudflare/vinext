export async function getStaticPaths() {
  return { paths: [{ params: { a: "x", b: "listed" } }], fallback: false };
}

export async function getStaticProps({ params }: { params: { a: string; b: string } }) {
  return { props: { path: `${params.a}/${params.b}` } };
}

export default function Page({ path }: { path: string }) {
  return <div id="route">gen page: {path}</div>;
}
