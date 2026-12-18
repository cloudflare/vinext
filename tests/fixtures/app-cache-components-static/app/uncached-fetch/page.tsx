import { Suspense } from "react";

// A fetch with no cache config outside "use cache" is request-time data with
// cacheComponents, so the page is never stored whole.
async function Data() {
  const value = await (await fetch("data:text/plain,uncached-value")).text();
  return <p id="data">{value}</p>;
}

export default function UncachedFetchPage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Data />
    </Suspense>
  );
}
