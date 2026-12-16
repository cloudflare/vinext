import { Suspense } from "react";

// Tags alone aren't a cache config: with cacheComponents, the fetch is
// request-time data, so the page is never stored whole.
async function Data() {
  const value = await (
    await fetch("data:text/plain,tagged-value", { next: { tags: ["tagged"] } })
  ).text();
  return <p id="data">{value}</p>;
}

export default function TaggedFetchPage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Data />
    </Suspense>
  );
}
