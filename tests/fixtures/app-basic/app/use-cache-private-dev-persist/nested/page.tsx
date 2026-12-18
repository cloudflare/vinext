import { Suspense } from "react";
import { cacheTag } from "next/cache";

async function getChildValue() {
  "use cache: private";
  cacheTag("use-cache-private-dev-persist-child");
  return `${Math.random()}`;
}

// Reuses the child value the page already read earlier in the request.
async function getParentValue() {
  "use cache: private";
  return `${await getChildValue()}:${new Date().toISOString()}-${Math.random()}`;
}

async function PrivateValue() {
  const child = await getChildValue();
  return (
    <>
      <p id="child">{child}</p>
      <p id="value">{await getParentValue()}</p>
    </>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <PrivateValue />
    </Suspense>
  );
}
