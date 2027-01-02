// Ported from Next.js: test/e2e/app-dir/app-invalid-revalidate/fixtures/unstable-cache
import { unstable_cache } from "next/cache";

export default async function Page() {
  // @ts-expect-error -- deliberately invalid, as in the Next.js fixture
  await unstable_cache(async () => Date.now(), [], { revalidate: "1" })();
  return <p>hello world</p>;
}
