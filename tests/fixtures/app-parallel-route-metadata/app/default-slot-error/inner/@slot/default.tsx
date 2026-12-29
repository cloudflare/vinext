// The slot has no page at /default-slot-error/inner, so it renders this
// default.tsx, whose own head error reaches the slot's outlet.
export async function generateViewport() {
  await Promise.resolve();
  throw new Error("default slot viewport error");
}

export default function Default() {
  return <div>default slot default</div>;
}
