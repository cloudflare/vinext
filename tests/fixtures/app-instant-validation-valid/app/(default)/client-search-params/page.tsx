"use client";
// Not in the Next.js fixture: a client page that reads `searchParams` inside
// <Suspense> keeps its static shell.
import { Suspense, use } from "react";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function Query({ searchParams }: { searchParams: SearchParams }) {
  const query = use(searchParams);
  return <p>{Object.keys(query).length} query params</p>;
}

export default function Page({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main>
      <p>The shell is static.</p>
      <Suspense fallback={<p>Loading...</p>}>
        <Query searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
