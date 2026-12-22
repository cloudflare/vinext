import { cacheLife, cacheTag } from "next/cache";
import { connection } from "next/server";

// Flight serializes a getter's value, so the Response Store regenerates this value by
// calling the function with the encoded argument. It stays fresh for five minutes,
// longer than a deployed KV test takes even with the colo caching each read for a
// minute, so only revalidating its tag makes it stale within a test.
// The value carries when it was produced, and the page when it asked for it, so a
// test can tell how old a cached value is and which request produced it.
async function getValue(value: { id: string }): Promise<{ value: string; producedAt: number }> {
  "use cache: remote";
  cacheLife({ revalidate: 300, expire: 600 });
  cacheTag(value.id);
  return { value: `${value.id}:${crypto.randomUUID()}`, producedAt: Date.now() };
}

export default async function UseCacheGetterArgsTaggedPage({
  searchParams,
}: {
  searchParams: Promise<{ run?: string | string[] }>;
}) {
  await connection();
  // A test passes a `run` of its own, so each attempt gets its own cache entry and
  // tag, which no earlier revalidation or regeneration can touch.
  const { run } = await searchParams;
  const id =
    typeof run === "string" && /^[\w-]{1,64}$/.test(run)
      ? `getter-args-tagged:${run}`
      : "getter-args-tagged";
  const input = {
    get id() {
      return id;
    },
  };
  // A value produced before the page asked for it came from the cache: stored by an
  // earlier request, or regenerated in its background.
  const requestedAt = Date.now();
  const { value, producedAt } = await getValue(input);
  return (
    <output
      data-testid="getter-args-tagged"
      data-produced-at={producedAt}
      data-requested-at={requestedAt}
    >
      {value}
    </output>
  );
}
