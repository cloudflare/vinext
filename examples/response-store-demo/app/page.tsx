import Link from "next/link";
import { CacheStatusProbe } from "./components/cache-status-probe";

export const revalidate = 0;

export default function HomePage() {
  return (
    <main>
      <h1>vinext cache adapters</h1>
      <p className="tagline">
        vinext persists ISR and <code>&quot;use cache: remote&quot;</code> values through the configured
        Cloudflare cache adapters; plain <code>&quot;use cache&quot;</code> stays in each isolate&apos;s
        memory, as in Next.js. This demo is deployed with both Workers Response Store and Workers Cache +
        KV.
      </p>

      <CacheStatusProbe path="/cached/intro" />

      <h2>Pick a demo route</h2>
      <section className="grid">
        <div className="card">
          <h3>
            <span className="badge">ISR</span> Static page
          </h3>
          <p>
            Renders a server timestamp under <code>revalidate = 60</code>. Every reload after the
            first should hit the cache layer.
          </p>
          <Link prefetch={false} href="/cached/intro">Open /cached/intro &rarr;</Link>
        </div>

        <div className="card">
          <h3>
            <span className="badge">Tags</span> Tagged content
          </h3>
          <p>
            A tagged <code>fetch()</code> during render attaches <code>post:&lt;slug&gt;</code> to
            the page's cache entry. Try <code>revalidateTag(&quot;post:featured&quot;)</code> from
            the panel.
          </p>
          <Link prefetch={false} href="/cached/featured">Open /cached/featured &rarr;</Link>
        </div>

        <div className="card">
          <h3>
            <span className="badge">Route</span> Cached route handler
          </h3>
          <p>
            <code>/api/now</code> caches a JSON payload for 30s. Watch the timestamp freeze, then
            refresh after the revalidate window.
          </p>
          <Link prefetch={false} href="/api/now">Open /api/now &rarr;</Link>
        </div>

        <div className="card">
          <h3>
            <span className="badge">Data</span> Use cache
          </h3>
          <p>
            A dynamic page runs for every request while a{" "}
            <code>&quot;use cache: remote&quot;</code> function keeps the same UUID in the configured
            data cache.
          </p>
          <Link prefetch={false} href="/use-cache">Open /use-cache &rarr;</Link>
        </div>

        <div className="card">
          <h3>
            <span className="badge">Dynamic</span> Always-fresh
          </h3>
          <p>
            A delayed <code>cookies()</code> read for comparison. The Worker completes the
            personalized stream privately on every request without writing an ISR entry.
          </p>
          <Link prefetch={false} href="/dynamic">Open /dynamic &rarr;</Link>
        </div>

        <div className="card">
          <h3>
            <span className="badge">Dynamic</span> Build-time bypass
          </h3>
          <p>
            An explicit <code>dynamic = &quot;force-dynamic&quot;</code> route bypasses the response
            cache lookup and renders a fresh UUID on every request.
          </p>
          <Link prefetch={false} href="/force-dynamic">Open /force-dynamic &rarr;</Link>
        </div>

        <div className="card">
          <h3>
            <span className="badge">Prefetch</span> Prefetch shells
          </h3>
          <p>
            Logs the loading-shell and search-param prefetches of static pages, with their cache
            status and size.
          </p>
          <Link prefetch={false} href="/prefetch-shells">Open /prefetch-shells &rarr;</Link>
        </div>
      </section>
    </main>
  );
}
