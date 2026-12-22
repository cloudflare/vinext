import { Suspense } from "react";
import { prefetch as prefetchStage } from "next/cache";
import { connection } from "next/server";

// A request render awaits the `prefetch()` render-stage boundary, which
// resolves at once there.
async function Content({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  await prefetchStage();
  const { id } = await params;
  return <p id="prefetch-content">prefetch content {id}</p>;
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Content params={params} />
    </Suspense>
  );
}
