// The first of three routes for `/chain/a/b/c/<id>`: a `fallback: false` page
// that lists only `listed`, then the closed App catch-all next to it, then
// `pages/chain/a/[...all]`. Five segments keep `app/[x]/[y]/[z]` out of it.
export async function getStaticPaths() {
  return { paths: [{ params: { id: "listed" } }], fallback: false };
}

export async function getStaticProps({ params }: { params: { id: string } }) {
  return { props: { id: params.id } };
}

export default function Page({ id }: { id: string }) {
  return <div id="route">pages chain id: {id}</div>;
}
