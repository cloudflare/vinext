import { Suspense } from "react";
import { RacePanel } from "./race-panel";
import { Deferred } from "./deferred";

export const dynamic = "force-dynamic";

// Issue #5376. The page's data is slow, so the shell flushes late, and the
// deferred server component reads its client reference just after it: a read
// of a reference imported after the streamed panel links the panel's
// stylesheet, which React's head has already been written without.
export default async function StreamedRace({
  searchParams,
}: {
  searchParams: Promise<{ delay?: string }>;
}) {
  const { delay } = await searchParams;
  await new Promise((resolve) => setTimeout(resolve, 30));
  return (
    <main>
      <Suspense fallback={<p data-testid="race-panel-fallback">loading</p>}>
        <RacePanel />
      </Suspense>
      <Suspense fallback={<p data-testid="race-late-fallback">loading</p>}>
        <Deferred delay={Number(delay ?? 0)} />
      </Suspense>
    </main>
  );
}
