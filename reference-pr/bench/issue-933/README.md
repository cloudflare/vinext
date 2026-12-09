# Issue #933 benchmark harness

App: `platformatic/k8s-watt-performance-demo`, branch `ecommerce`, folder `next/`
(dynamic App Router pages reading a JSON "database" with a 1-5 ms delay).

Two copies of that folder were built on one machine (8 cores, Node 24.22.3, React 19.3.1):

- Next.js 16.4.6, `next build` then `next start`.
- vinext from this branch (`packages/vinext`, built), `vinext build` then `vinext start`,
  with a `vite.config.ts` holding only `vinext()`.

Two edits to the app, applied to both copies: `src/instrumentation.ts` imports the
database only when `NEXT_RUNTIME === 'nodejs'` (Next 16.4.6 refuses the `fs` import
in the edge instrumentation build), and `tsconfig.json` uses `moduleResolution:
bundler` (the repo's `NodeNext` setting fails Next's type check).

`load.mjs` replays the k6 route mix of `lib/loadtest-ecommerce.sh` as a closed loop.
`cpu.sh <pid> <port> <concurrency> <seconds>` reports the server process CPU time
per request next to the load result. Use CPU time per request as the main number:
it holds steady when the machine is busy, while throughput does not.

Results, 10 concurrent connections, 15 s per run, runs alternated:

| Server         | CPU ms / request | req/s         | p50 ms | p99 ms  | HTML KB |
| -------------- | ---------------- | ------------- | ------ | ------- | ------- |
| vinext         | 6.96, 7.54, 6.53 | 191, 183, 205 | 45-52  | 104-114 | 36-37   |
| Next.js 16.4.6 | 6.31, 6.47, 6.52 | 178, 180, 174 | 51-54  | 119-138 | 31      |
