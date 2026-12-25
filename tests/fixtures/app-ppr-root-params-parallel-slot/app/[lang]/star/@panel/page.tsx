// generateStaticParams comes through an export-all, which Next.js reads from
// the module namespace: the slot gives `lang` its value here too.
export * from "./params";

export default function Panel() {
  return <p>panel</p>;
}
