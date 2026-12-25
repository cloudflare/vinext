// Not in the Next.js fixture: a "use cache: private" call inside <Suspense>
// leaves the static shell intact.
import { Suspense } from "react";

async function getPrivateValue() {
  "use cache: private";
  return "private value";
}

async function Private() {
  return <p>{await getPrivateValue()}</p>;
}

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p>Loading...</p>}>
        <Private />
      </Suspense>
    </main>
  );
}
