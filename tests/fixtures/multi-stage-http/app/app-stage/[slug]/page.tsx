import { cacheLife } from "next/cache";
import { draftMode } from "next/headers";

// Cache Components rejects a `revalidate` segment config. The token is cached
// data instead, and its 60-second `cacheLife` sets the route's revalidate as
// the export did. Draft mode skips the cache, so a draft render mints its own.
// `slug` is an argument so each path keeps its own token.
async function getRenderToken(slug: string): Promise<string> {
  "use cache";
  cacheLife({ revalidate: 60 });
  void slug;
  return crypto.randomUUID();
}

// Every slug the tests request is new. Under Cache Components such a slug
// would otherwise resume the route's fallback shell (Next.js's PRERENDER
// fallback mode, build/templates/app-page-runtime.ts:1229-1269, v16.4.6),
// a dynamic response no shared cache stores. "blocking" renders the whole
// page for the slug and stores it under its path, as ISR did with the
// `revalidate` export (build/static-paths/param-matching.ts:206-207).
export const unstable_paramMatching = { slug: "blocking" };

export default async function AppStagePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const isDraftMode = (await draftMode()).isEnabled;
  const renderToken = await getRenderToken(slug);
  return (
    <main data-draft-mode={String(isDraftMode)} data-render-token={renderToken} data-slug={slug}>
      App HTTP stage render-token:{renderToken}
    </main>
  );
}
