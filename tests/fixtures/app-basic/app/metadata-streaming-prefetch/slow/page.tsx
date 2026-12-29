// Ported from Next.js: test/e2e/app-dir/metadata-streaming/app/slow/page.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming/app/slow/page.tsx
export const dynamic = "force-dynamic";

export async function generateMetadata() {
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  return {
    title: "slow page",
    description: "slow page description",
  };
}

export default function MetadataStreamingPrefetchSlow() {
  return <p id="slow">slow</p>;
}
