// A static export has no server, so this never runs; the build warns about it.
// The test also builds it as proxy.ts, so it is a default export.
export default function middleware() {
  return new Response("from middleware");
}
