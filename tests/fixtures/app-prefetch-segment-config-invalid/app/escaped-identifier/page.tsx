// `pre\u0066etch` decodes to the segment config name. The module never spells
// that name out, so a pre-filter on the raw source can't find it.
export const pre\u0066etch = "allow-runtime";

export default function Page() {
  return <p>Escaped segment config identifier</p>;
}
