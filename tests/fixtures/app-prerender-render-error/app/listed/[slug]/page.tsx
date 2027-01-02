// A path listed by generateStaticParams whose render throws. `next build`
// fails: app-render.tsx rethrows any render error while
// `isBuildTimePrerendering` is set.
export async function generateStaticParams(): Promise<{ slug: string }[]> {
  return [{ slug: "a" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  throw new Error(`boom from listed page render: ${slug}`);
}
