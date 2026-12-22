// A static export has no server, so this API route never runs; the build
// warns about it. The test removes it to check that a `pages/api` with no
// API route doesn't warn, and moves it to `pages/api.ts`, the root API route.
export default function handler(_req: unknown, res: { json(body: unknown): void }) {
  res.json({ hello: "world" });
}
