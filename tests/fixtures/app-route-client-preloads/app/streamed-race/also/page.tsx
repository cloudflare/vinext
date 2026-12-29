import { Suspense } from "react";
import { RacePanel } from "../race-panel";

export const dynamic = "force-dynamic";

// A second route rendering the panel keeps it out of /streamed-race's client
// reference group, so its stylesheet is a file of its own.
export default function StreamedRaceAlso() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <RacePanel />
    </Suspense>
  );
}
