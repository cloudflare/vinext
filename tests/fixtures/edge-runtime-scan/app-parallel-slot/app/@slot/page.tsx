// No runtime of its own: the main page's `nodejs` is the route's runtime, so
// the root layout's `edge` doesn't apply.
export default function Slot() {
  return <p>Slot</p>;
}
