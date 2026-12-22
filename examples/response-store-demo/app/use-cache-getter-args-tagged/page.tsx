import { cacheLife, cacheTag } from "next/cache";
import { connection } from "next/server";

// Flight serializes a getter's value, so the Response Store regenerates this value by
// calling the function with the encoded argument. It stays fresh for a minute, so only
// revalidating its tag makes it stale within a test.
// The value carries when it was produced, and the page when it was rendered, so a
// test can tell a fresh cached value from one served stale while it regenerates.
async function getValue(value: { id: string }): Promise<{ value: string; producedAt: number }> {
  "use cache: remote";
  cacheLife({ revalidate: 60, expire: 120 });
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
  const { value, producedAt } = await getValue(input);
  return (
    <output
      data-testid="getter-args-tagged"
      data-produced-at={producedAt}
      data-rendered-at={Date.now()}
    >
      {value}
    </output>
  );
}
