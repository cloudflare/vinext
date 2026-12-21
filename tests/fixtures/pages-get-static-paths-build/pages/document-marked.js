// A valid getStaticProps page whose custom _document sets the prerender's
// internal render-error marker on its response; it still prerenders.
export async function getStaticProps() {
  return { props: {} };
}

export default function DocumentMarked() {
  return <p>document marked</p>;
}
