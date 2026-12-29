// A layout-only route renders this default as its children: Next.js checks
// only its value, and reads no prefetch hint from it.
export const prefetch = "force-disabled";

export default function Default() {
  return <p>Layout-only default</p>;
}
