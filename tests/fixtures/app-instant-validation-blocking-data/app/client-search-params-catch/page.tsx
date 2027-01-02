"use client";
// Catching the hole of a client page's `searchParams` can't complete the
// shell: the HTML render is aborted with the Flight render, before the hole
// rejects.
import { use } from "react";

type Query = Record<string, string | string[] | undefined>;

export default function Page({ searchParams }: { searchParams: Promise<Query> }) {
  const query = use(searchParams.catch((): Query => ({})));
  return <main>{Object.keys(query).length} query params</main>;
}
