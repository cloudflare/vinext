// Like Next.js test/e2e/app-dir/use-cache-hanging-inputs/app/bound-args, with
// a closure capture that never resolves. Next.js times the fill out instead
// of hanging the build.
export default function Page() {
  const promise = new Promise<string>(() => {});

  async function Cached() {
    "use cache";

    return <p id="result">{await promise}</p>;
  }

  return <Cached />;
}
