import { cacheLife } from "next/cache";
import { draftMode } from "next/headers";

// Cache Components replaces `export const revalidate = 60` with a cached page.
// With generateStaticParams, a slug it doesn't list is rendered and stored on
// its first request.
export function generateStaticParams() {
  return [{ slug: "pregenerated" }];
}

export default async function AppStagePage({ params }: { params: Promise<{ slug: string }> }) {
  "use cache";
  cacheLife({ revalidate: 60 });
  const { slug } = await params;
  const isDraftMode = (await draftMode()).isEnabled;
  const renderToken = crypto.randomUUID();
  return (
    <main data-draft-mode={String(isDraftMode)} data-render-token={renderToken} data-slug={slug}>
      App HTTP stage render-token:{renderToken}
    </main>
  );
}
