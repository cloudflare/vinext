// Next.js stores a metadata route's 404 response at build time, as it does a
// 3xx one (export/routes/app-route.ts).
export default function Icon() {
  return new Response("gone", { status: 404, headers: { "content-type": "text/plain" } });
}
