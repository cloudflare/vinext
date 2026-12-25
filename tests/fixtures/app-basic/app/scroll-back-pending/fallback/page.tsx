export const dynamic = "force-dynamic";

// Behind an empty loading.tsx: the navigation commits the URL and the fallback
// before this page resolves.
export default async function SlowFallbackPage() {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  return <h1 id="scroll-back-pending-fallback">Slow</h1>;
}
