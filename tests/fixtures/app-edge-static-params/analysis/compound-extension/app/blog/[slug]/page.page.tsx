// Under pageExtensions ["page.tsx"], Next.js names this page /blog/[slug]/page.
export const runtime = "edge";

export function generateStaticParams() {
  return [{}];
}

export default function BlogPost() {
  return null;
}
