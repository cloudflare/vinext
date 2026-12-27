import { RaceLate } from "./race-late";

// Resolves `delay` ms after the page, so the Flight stream names the client
// reference it renders just after the shell's.
export async function Deferred({ delay }: { delay: number }) {
  await new Promise((resolve) => setTimeout(resolve, delay));
  return <RaceLate />;
}
