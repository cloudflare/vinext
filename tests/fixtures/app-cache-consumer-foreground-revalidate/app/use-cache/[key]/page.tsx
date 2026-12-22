// Like the unstable_cache page, with a nested "use cache" as the stale inner
// entry (Next.js use-cache-wrapper.ts, `willConsumerServerCache`).
import { cacheLife, cacheTag } from "next/cache";
import { connection } from "next/server";

async function getInnerValue() {
  "use cache";
  cacheLife({ revalidate: 900, expire: 3600 });
  cacheTag("cache-consumer-foreground-revalidate-use-cache");

  return Date.now();
}

async function getOuterValue(key: string) {
  "use cache";
  cacheLife({ revalidate: 60, expire: 300 });

  return {
    key,
    innerValue: await getInnerValue(),
  };
}

export default async function Page({ params }: { params: Promise<{ key: string }> }) {
  await connection();

  const { key } = await params;
  const value = await getOuterValue(key);

  return <p id="inner-value">{value.innerValue}</p>;
}
