// Next.js' analyzer reads a specifier's local name, so it misses this alias
// before compiling, but collecting the page fails the build (error E502).
export const runtime = "edge";

function staticParams() {
  return [{ slug: "hello" }];
}

export { staticParams as generateStaticParams };

export default async function BlogPost({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p>post {slug}</p>;
}
