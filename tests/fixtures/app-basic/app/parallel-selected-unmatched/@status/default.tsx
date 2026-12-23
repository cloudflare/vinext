// Only rendered on a hard navigation. Next.js strict route matching omits a
// matcher with a slot that has neither a page nor a default, so /foo and
// /target/[id] need this one. A soft navigation keeps the slot's active state.
export default function StatusDefault() {
  return <p id="statusDefault">status default</p>;
}
