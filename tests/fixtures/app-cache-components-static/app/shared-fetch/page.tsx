import { Suspense } from "react";

// A fetch with no cache config memoized in module scope: the first request
// creates the promise, and every later request awaits the same one. Each of
// them renders the fetch's data, so none of them may be stored whole.
let shared: Promise<string> | undefined;

function getSharedValue(): Promise<string> {
  shared ??= fetch("data:text/plain,shared-value").then((response) => response.text());
  return shared;
}

async function Data() {
  return <p id="data">{await getSharedValue()}</p>;
}

export default function SharedFetchPage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Data />
    </Suspense>
  );
}
