import { Suspense } from "react";
import { navigation } from "next/cache";
import { connection } from "next/server";

// Mirrors Next.js's segment-cache/prefetch-app-shell fixture: a request render
// awaits the `navigation()` render-stage boundary, which resolves at once there.
async function Content({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  await navigation();
  const { id } = await params;
  return <p id="navigation-content">navigation content {id}</p>;
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Content params={params} />
    </Suspense>
  );
}
