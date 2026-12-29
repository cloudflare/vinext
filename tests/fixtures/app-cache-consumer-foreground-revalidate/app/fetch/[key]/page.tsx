// Like the unstable_cache page, with a cached fetch as the stale inner entry
// (Next.js patch-fetch.ts, `willConsumerServerCache`).
import { cacheLife } from "next/cache";
import { headers } from "next/headers";

async function getOuterValue(origin: string, key: string) {
  "use cache";
  cacheLife({ revalidate: 60, expire: 300 });

  const response = await fetch(`${origin}/api/now`, {
    cache: "force-cache",
    next: { tags: ["cache-consumer-foreground-revalidate-fetch"] },
  });

  return {
    key,
    innerValue: await response.text(),
  };
}

export default async function Page({ params }: { params: Promise<{ key: string }> }) {
  const host = (await headers()).get("host");

  const { key } = await params;
  const value = await getOuterValue(`http://${host}`, key);

  return <p id="inner-value">{value.innerValue}</p>;
}
