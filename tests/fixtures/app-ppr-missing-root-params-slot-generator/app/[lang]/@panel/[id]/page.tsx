// The only generator of `/[lang]/[id]` is the parallel slot's, which Next.js
// chains with the main tree's (collectAppPageSegments). It gives `id` a value
// but not the root param `lang`.
export async function generateStaticParams() {
  return [{ id: "1" }];
}

export default function Panel() {
  return <p>panel</p>;
}
