// The URL comes from the test through Vite's `define`; the fallback is never
// reached in practice.
const PROBE_URL = process.env.VINEXT_FETCH_CACHE_MODE_PROBE_URL ?? "http://127.0.0.1:9/";

// A plain server-side fetch, with no `cache` option unless `init` gives one,
// as a client library (supabase-js, for example) would make it. The page's
// segment config decides how vinext caches it. Each page fetches its own
// upstream path, so no page reads a data-cache entry another page stored.
export async function FetchProbe({ path, init }: { path: string; init?: RequestInit }) {
  let result: string;
  try {
    const res = await fetch(new URL(path, PROBE_URL), init);
    result = `ok:${await res.text()}`;
  } catch (error) {
    result = `error:${error instanceof Error ? error.message : String(error)}`;
  }
  return <p id="fetch-cache-mode-result">{result}</p>;
}
