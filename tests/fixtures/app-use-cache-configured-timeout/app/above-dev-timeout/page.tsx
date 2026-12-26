// Ported from Next.js test/e2e/app-dir/use-cache-configured-timeout/app/above-dev-timeout/page.tsx
// The cache body sleeps 6s, above the configured dev `useCacheTimeout` (4s).
async function getCachedData(): Promise<string> {
  "use cache";

  await new Promise((resolve) => setTimeout(resolve, 6_000));

  return "cached";
}

async function Cached() {
  const data = await getCachedData();

  return <p id="result">{data}</p>;
}

export default function Page() {
  return <Cached />;
}
