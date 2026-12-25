// Not in the Next.js fixtures: awaiting `searchParams` outside <Suspense>
// blocks the shell, as Next.js's prerender leaves it hanging
// (`makeHangingSearchParams` in server/request/search-params.ts).
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  return <main>Blocks on searchParams outside Suspense: {Object.keys(query).length}</main>;
}
