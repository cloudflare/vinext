"use client";
import { useSearchParams } from "next/navigation";
import { use } from "react";

let pending: Promise<string> | undefined;

export default function NotFound() {
  const searchParams = useSearchParams();
  // A no-store fetch would hang in a validated HTML render.
  pending ??= fetch("data:text/plain,boundary", { cache: "no-store" }).then((response) =>
    response.text(),
  );
  return (
    <p>
      not found {use(pending)} {searchParams.get("foo")}
    </p>
  );
}
