// ISR: cached, and regenerated a second after it is stored. It lists a path
// the closed route next to it rejects.
export const revalidate = 1;

export function generateStaticParams() {
  return [{ rest: ["prerendered"] }];
}

export default async function Page({ params }: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await params;
  return <p id="catch-all">{rest.join("/")}</p>;
}
