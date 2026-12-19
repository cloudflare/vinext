// Fixture for classifyAppRoute integration test: revalidate=false → static.
// Next.js treats revalidate=false as "never revalidate" (fully static, cache indefinitely).
// Also used by app-router-production-server.test.ts and prerender.test.ts to assert ISR cache
// stability for an indefinite cache policy. (`next build` rejects
// `revalidate = Infinity`, so `false` is the build-valid way to say this.)
// Ported from Next.js: https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config
export const revalidate = false;

export default function RevalidateFalsePage() {
  const timestamp = Date.now();
  return (
    <div data-testid="revalidate-false-test-page">
      <p>revalidate-false</p>
      <span data-testid="timestamp">{timestamp}</span>
    </div>
  );
}
