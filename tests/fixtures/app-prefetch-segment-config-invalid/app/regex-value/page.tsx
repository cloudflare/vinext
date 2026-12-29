// Next.js extracts a RegExp literal, then rejects it as a prefetch value.
export const prefetch = /auto/;

export default function RegexValuePage() {
  return <p>RegExp prefetch value</p>;
}
