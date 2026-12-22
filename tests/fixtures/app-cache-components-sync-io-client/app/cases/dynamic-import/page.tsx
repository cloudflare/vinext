import { Suspense } from "react";

import { Lazy } from "./client";

async function getLabel() {
  "use cache";
  await new Promise((resolve) => setTimeout(resolve, 50));
  return "lazy label";
}

// Rendered only once the cached data resolves, so its module starts loading at
// the end of the Flight payload.
async function Late() {
  const label = await getLabel();
  return <Lazy label={label} />;
}

// A next/dynamic() module the client prerender is still loading is waited
// for, not left to the browser.
export default function Page() {
  return (
    <Suspense fallback={<span id="lazy-loading">Loading...</span>}>
      <Late />
    </Suspense>
  );
}
