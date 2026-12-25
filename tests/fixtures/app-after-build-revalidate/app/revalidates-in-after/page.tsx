import { revalidateTag } from "next/cache";
import { after } from "next/server";

// Next.js' AfterContext runs after() callbacks under withExecuteRevalidates()
// (server/after/after-context.ts), so the build waits for this invalidation,
// the CDN adapter's purge included, before it uses the page.
export default function Page() {
  after(() => {
    revalidateTag("after-build-revalidate");
  });
  return <div>Page that revalidates a tag in after()</div>;
}
