// Next.js never analyzes a default before compiling, but it collects this one
// for /dash and fails the build (error E502).
export const runtime = "edge";

export function generateStaticParams() {
  return [{}];
}

export default function ExtraDefault() {
  return null;
}
