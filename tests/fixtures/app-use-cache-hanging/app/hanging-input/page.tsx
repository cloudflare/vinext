// Like Next.js test/e2e/app-dir/use-cache-hanging-inputs/app/uncached-promise,
// with an argument that never resolves. Next.js stops serializing the
// arguments (`createHangingInputAbortSignal` in dynamic-rendering.ts), so the
// fill times out instead of hanging the build.
async function Cached({ promise }: { promise: Promise<string> }) {
  "use cache";

  return <p id="result">{await promise}</p>;
}

export default function Page() {
  return <Cached promise={new Promise<string>(() => {})} />;
}
