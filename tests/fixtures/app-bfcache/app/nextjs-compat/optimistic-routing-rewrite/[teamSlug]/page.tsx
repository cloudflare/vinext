import { connection } from "next/server";
import { Suspense } from "react";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-rewrite-detection-regression/app/[teamSlug]/page.tsx
async function DynamicTeam({ params }: { params: Promise<{ teamSlug: string }> }) {
  await connection();
  const { teamSlug } = await params;
  return (
    <h1 id="team-page" data-slug={teamSlug}>
      Team: {teamSlug}
    </h1>
  );
}

export default function TeamPage({ params }: { params: Promise<{ teamSlug: string }> }) {
  return (
    <main>
      <Suspense fallback={<div id="team-loading">Loading team...</div>}>
        <DynamicTeam params={params} />
      </Suspense>
    </main>
  );
}
