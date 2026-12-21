// A valid page whose custom _document sets the prerender's internal
// render-error marker; it still prerenders.
export default function DocumentMarked() {
  return <p>document marked</p>;
}
