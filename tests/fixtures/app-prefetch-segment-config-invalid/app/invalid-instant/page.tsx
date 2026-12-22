// Next.js checks every value before the "use client" and cacheComponents
// checks, so this reports the invalid instant value.
export const instant = "invalid";
export const prefetch = "auto";

export default function Page() {
  return <p>Invalid instant value</p>;
}
