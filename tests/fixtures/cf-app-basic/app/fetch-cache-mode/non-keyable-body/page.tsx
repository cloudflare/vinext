const PROBE_URL = process.env.VINEXT_FETCH_CACHE_MODE_PROBE_URL ?? "http://127.0.0.1:9/";

// The same cached POST twice, with a body the runtime converts to a string
// (so vinext builds it into a Request), first with `cache: "force-cache"` and
// then with `cache: "reload"`. Next.js keys the data cache on the caller's
// `cache` mode, so the two must not share an entry: the second fetch reaches
// the upstream server too.
async function cachedPost(cache: RequestCache): Promise<string> {
  const res = await fetch(new URL("non-keyable-body", PROBE_URL), {
    method: "POST",
    body: { toString: () => "payload" } as unknown as BodyInit,
    cache,
    next: { revalidate: 60 },
  });
  return res.text();
}

export default async function FetchCacheModeNonKeyableBodyPage() {
  let result: string;
  try {
    const first = await cachedPost("force-cache");
    const second = await cachedPost("reload");
    result = `ok:${first},${second}`;
  } catch (error) {
    result = `error:${error instanceof Error ? error.message : String(error)}`;
  }
  return <p id="fetch-cache-mode-result">{result}</p>;
}
