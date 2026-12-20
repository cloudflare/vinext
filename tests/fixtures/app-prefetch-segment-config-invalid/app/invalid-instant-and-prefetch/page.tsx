// Next.js reports every invalid value, instant first.
export const instant = { bogus: true };
export const prefetch = "allow-runtime";

export default function Page() {
  return <p>Invalid instant and prefetch values</p>;
}
