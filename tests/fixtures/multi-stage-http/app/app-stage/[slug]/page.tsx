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
