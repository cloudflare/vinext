// Next.js collects the root not-found as /_not-found and fails the build
// (error E502).
export const runtime = "edge";

export function generateStaticParams() {
  return [{}];
}

export default function NotFound() {
  return null;
}
