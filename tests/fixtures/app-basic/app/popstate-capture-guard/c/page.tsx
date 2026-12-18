"use client";
import { use, useEffect } from "react";

// Renders the query of the render that delivered it, and records each one.
export default function PopstateCaptureGuardC({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q } = use(searchParams);
  useEffect(() => {
    const w = window as unknown as { __popstateCaptureQueries?: Array<string | undefined> };
    (w.__popstateCaptureQueries ??= []).push(q);
  }, [q]);
  return <p id="popstate-capture-query">{q}</p>;
}
