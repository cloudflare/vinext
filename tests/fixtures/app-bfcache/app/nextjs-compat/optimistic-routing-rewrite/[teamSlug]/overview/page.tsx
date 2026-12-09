import { connection } from "next/server";
import { Suspense } from "react";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-rewrite-detection-regression/app/[teamSlug]/overview/page.tsx
async function DynamicOverview({ params }: { params: Promise<{ teamSlug: string }> }) {
  await connection();
  const { teamSlug } = await params;
  return (
    <h1 id="overview-page" data-slug={teamSlug}>
      Overview: {teamSlug}
    </h1>
  );
}

// A static visible segment below [teamSlug]: the rewrite of team-shorter to
// team-shorter/overview renders it with no URL part to feed it.
export default function OverviewPage({ params }: { params: Promise<{ teamSlug: string }> }) {
  return (
    <main>
      <Suspense fallback={<div id="team-loading">Loading team...</div>}>
        <DynamicOverview params={params} />
      </Suspense>
    </main>
  );
}
