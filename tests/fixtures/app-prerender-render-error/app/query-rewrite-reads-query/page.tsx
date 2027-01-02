// A page that throws only for the query a `beforeFiles` rewrite in
// next.config.mjs adds. `next build` renders it without request rewrites, and
// reading `searchParams` leaves it dynamic, so no build fails for it.
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.ReactNode> {
  const { from } = await searchParams;
  if (from === "rewrite") throw new Error("boom from the query a rewrite added");
  return <p>query rewrite</p>;
}
