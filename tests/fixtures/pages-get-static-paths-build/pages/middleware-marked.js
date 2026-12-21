// A valid page whose middleware response sets the prerender's internal
// render-error marker; it still prerenders.
export default function MiddlewareMarked() {
  return <p>middleware marked</p>;
}
