// Only a metadata file with a page extension is a route.
export const runtime = "edge";

export function generateStaticParams() {
  return [{}];
}

export default function Icon() {
  return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } });
}
