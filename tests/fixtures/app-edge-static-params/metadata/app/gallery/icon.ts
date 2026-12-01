// Next.js rejects this metadata file at build time, even without a dynamic
// segment (error E42).
export const runtime = "edge";

export function generateStaticParams() {
  return [{}];
}

export default function Icon() {
  return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
    headers: { "content-type": "image/svg+xml" },
  });
}
