// Any other status from 400 up leaves a metadata route dynamic, without
// failing the build (export/routes/app-route.ts).
export default function Icon() {
  return new Response("unavailable", { status: 503, headers: { "content-type": "text/plain" } });
}
