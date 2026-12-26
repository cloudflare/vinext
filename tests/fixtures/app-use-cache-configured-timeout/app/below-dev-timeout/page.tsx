// Ported from Next.js test/e2e/app-dir/use-cache-configured-timeout/app/below-dev-timeout/page.tsx
// The cache body sleeps 3s, between the prerender clamp (1.8s) and the
// configured dev `useCacheTimeout` (4s).
async function getCachedData(): Promise<string> {
  "use cache";

  await new Promise((resolve) => setTimeout(resolve, 3_000));

  return "cached";
}

async function Cached() {
  const data = await getCachedData();

  return <p id="result">{data}</p>;
}

export default function Page() {
  return <Cached />;
}
