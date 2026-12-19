const mode = "allow-runtime";

// Not a literal, so Next.js can't read it statically and skips its checks.
export const prefetch = mode;

export default function Page() {
  return <p id="runtime-value">Runtime prefetch value</p>;
}
