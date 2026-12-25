// Gives only `slug` a value, never the root param `region`. Path discovery
// visits this route after `/[lang]`, whose generator needs the Worker runtime.
export async function generateStaticParams() {
  return [{ slug: "intro" }];
}

export default function Page() {
  return <p>docs</p>;
}
