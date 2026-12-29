import { RaceLate } from "../race-late";

export const dynamic = "force-dynamic";

// Keeps the late component's stylesheet a file of its own too.
export default function StreamedRaceLate() {
  return <RaceLate />;
}
