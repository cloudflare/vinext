// ISR: cached, and regenerated a second after it is stored. It lists a path
// the closed route next to it rejects, and one a rewrite sends to another such
// path (next.config.mjs).
export const revalidate = 1;

export function generateStaticParams() {
  return [{ rest: ["prerendered"] }, { rest: ["aliased"] }];
}

export default async function Page({ params }: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await params;
  return <p id="catch-all">{rest.join("/")}</p>;
}
