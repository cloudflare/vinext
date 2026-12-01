// Next.js rejects this file at build time: a page cannot export both
// `runtime = "edge"` and `generateStaticParams` (error E42).
export const runtime = "edge";

export function generateStaticParams() {
  return [{ slug: "hello" }];
}

export default async function BlogPost({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p>post {slug}</p>;
}
