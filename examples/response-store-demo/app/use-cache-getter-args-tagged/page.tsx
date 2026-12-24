import { AsyncLocalStorage } from "node:async_hooks";
import { cacheLife, cacheTag } from "next/cache";
import { connection } from "next/server";

// The id of the request whose page called the cached function. A background
// regeneration keeps the id of the request that started it, or none when the
// Response Store calls the function itself.
const pageRequest = new AsyncLocalStorage<string>();

// Flight serializes a getter's value, so the Response Store regenerates this value by
// calling the function with the encoded arguments. It stays fresh for five minutes,
// longer than a deployed KV test takes even with the colo caching each read for a
// minute, so only revalidating its tag makes it stale within a test. With `short`,
// it keeps the one-minute profile instead, for a deployment whose edge copy can only
// go stale when its max-age ends.
// The value carries when it was produced, and by which request, so a test can tell
// how old a cached value is and whether the request that returned it produced it.
async function getValue(
  value: { id: string },
  short: boolean,
): Promise<{ value: string; producedAt: number; producedBy: string | null }> {
  "use cache: remote";
  cacheLife(short ? { revalidate: 60, expire: 120 } : { revalidate: 300, expire: 600 });
  cacheTag(value.id);
  return {
    value: `${value.id}:${crypto.randomUUID()}`,
    producedAt: Date.now(),
    producedBy: pageRequest.getStore() ?? null,
  };
}

export default async function UseCacheGetterArgsTaggedPage({
  searchParams,
}: {
  searchParams: Promise<{ run?: string | string[]; short?: string | string[] }>;
}) {
  await connection();
  // A test passes a `run` of its own, so each attempt gets its own cache entry and
  // tag, which no earlier revalidation or regeneration can touch.
  const { run, short } = await searchParams;
  const id =
    typeof run === "string" && /^[\w-]{1,64}$/.test(run)
      ? `getter-args-tagged:${run}`
      : "getter-args-tagged";
  const input = {
    get id() {
      return id;
    },
  };
  const requestId = crypto.randomUUID();
  const requestedAt = Date.now();
  const { value, producedAt, producedBy } = await pageRequest.run(requestId, () =>
    getValue(input, short === "1"),
  );
  return (
    <output
      data-testid="getter-args-tagged"
      data-produced-at={producedAt}
      data-requested-at={requestedAt}
      data-produced-here={String(producedBy === requestId)}
    >
      {value}
    </output>
  );
}
