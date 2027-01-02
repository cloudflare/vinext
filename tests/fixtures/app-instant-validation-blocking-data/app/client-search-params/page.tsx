"use client";
// A client page reads `searchParams` in the SSR render. Next.js's prerender
// leaves it hanging there too (`createPrerenderSearchParamsForClientPage` in
// server/request/search-params.ts), so reading it outside <Suspense> blocks
// the shell.
import { use } from "react";

export default function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = use(searchParams);
  return <main>Blocks on searchParams outside Suspense: {Object.keys(query).length}</main>;
}
