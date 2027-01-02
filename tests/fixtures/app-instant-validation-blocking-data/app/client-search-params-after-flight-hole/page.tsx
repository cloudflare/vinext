"use client";
import { use } from "react";

export default function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = use(searchParams);
  return <main>Blocks on searchParams outside Suspense: {Object.keys(query).length}</main>;
}
