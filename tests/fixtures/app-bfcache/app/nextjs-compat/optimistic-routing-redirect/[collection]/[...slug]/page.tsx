import { connection } from "next/server";
import { Suspense } from "react";
import { LinkAccordion } from "../../link-accordion";
import { PrefetchButton } from "../../prefetch-button";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-redirect-prefetch-loop-regression/app/[collection]/[...slug]/page.tsx
const root = "/nextjs-compat/optimistic-routing-redirect";

type Params = Promise<{ collection: string; slug: string[] }>;

// A sidebar of links under the same route, like the reported site.
const SIDEBAR = ["beta", "gamma", "delta", "epsilon", "zeta", "eta"];

// A static shell with one dynamic hole, so a full prefetch of a page under
// this route needs a runtime request rather than just the static segment data.
export default function DocsPage({ params }: { params: Params }) {
  return (
    <>
      <h1>A page under [collection]/[...slug]</h1>
      <Suspense fallback={<p>Loading docs...</p>}>
        <Body params={params} />
      </Suspense>
      <ul>
        {SIDEBAR.map((slug) => (
          <li key={slug}>
            <LinkAccordion href={`${root}/docs/${slug}`}>/docs/{slug}</LinkAccordion>
          </li>
        ))}
      </ul>
      <PrefetchButton href={`${root}/docs/changelog`} />
    </>
  );
}

async function Body({ params }: { params: Params }) {
  const { collection, slug } = await params;
  await connection();
  return (
    <p id="docs-params">
      {collection}/{slug.join("/")}
    </p>
  );
}
