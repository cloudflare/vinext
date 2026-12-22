// `next build` logs the error and `Failed to collect page data for /callback/[myParam]`.
export async function generateStaticParams(): Promise<{ myParam: string }[]> {
  throw new Error("boom from generateStaticParams");
}

export default async function Page({ params }: { params: Promise<{ myParam: string }> }) {
  const { myParam } = await params;
  return <p>{myParam}</p>;
}
