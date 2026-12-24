// Only the slot has a page for /baz: the children slot falls through to
// [...catchAll]/page.tsx, under [...catchAll]/layout.tsx.
export default function SlotBaz() {
  return <div>Slot page for /baz</div>;
}
