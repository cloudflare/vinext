export async function getStaticPaths() {
  return { paths: [{ params: { a: "x", b: "y", c: "listed" } }], fallback: false };
}

export async function getStaticProps({ params }: { params: { a: string; b: string; c: string } }) {
  return { props: { path: `${params.a}/${params.b}/${params.c}` } };
}

export default function Page({ path }: { path: string }) {
  return <div id="route">gen deep page: {path}</div>;
}
