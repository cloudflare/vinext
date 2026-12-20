import { Suspense } from "react";
import { Item } from "../../item";

export const ensureStatic = "navigation";

export function generateStaticParams() {
  return [{ slug: "prerendered" }];
}

export default function Page({ params }: { params: Promise<{ slug: string }> }) {
  return (
    <main>
      <h1 id="shell">Shell</h1>
      <Suspense fallback={<p id="loading">Loading</p>}>
        <Item params={params} />
      </Suspense>
    </main>
  );
}
