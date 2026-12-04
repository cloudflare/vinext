"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useLayoutEffect } from "react";

/** Records the params each commit renders. */
export function ParamsLog() {
  const id = String(useParams().id);

  useLayoutEffect(() => {
    const log = window as Window & { __shallowParamsLog?: string[] };
    (log.__shallowParamsLog ??= []).push(id);
  });

  return (
    <>
      <p data-testid="params-id">id: {id}</p>
      <Link href="/shallow-test/params/slow" data-testid="params-slow">
        slow
      </Link>
    </>
  );
}
