// A fetch with no cache config whose detached finally handler changes what the
// page renders. Next.js leaves the fetch hanging in the prerender, so the
// handler never runs there and the stored page says "before". Here the fetch
// runs and so does the handler, so the page must not be stored with "after".
export default async function DetachedFinallyPage() {
  let value = "before";
  let settled!: () => void;
  const done = new Promise<void>((resolve) => {
    settled = resolve;
  });
  void fetch("data:text/plain,detached-finally-value").finally(() => {
    value = "after";
    settled();
  });
  await done;
  return <p id="value">{value}</p>;
}
