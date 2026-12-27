// `instant` requires `cacheComponents`: without it, Next.js rejects the export.
export const instant = { prefetch: "static" };

export default function Page() {
  return <h1>instant</h1>;
}
