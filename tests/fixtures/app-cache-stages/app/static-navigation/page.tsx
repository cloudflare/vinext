import { Suspense } from "react";
import { navigation, prefetch } from "next/cache";

// A static prerender: both boundaries resolve in the final prerender, so the
// content stays in the static output.
async function Content() {
  await navigation();
  await prefetch();
  return <p id="static-content">static stage content</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Content />
    </Suspense>
  );
}
