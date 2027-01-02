"use client";
import { use } from "react";

let pending: Promise<string> | undefined;

export default function NotFound() {
  // A no-store fetch would hang in a validated HTML render.
  pending ??= fetch("data:text/plain,boundary", { cache: "no-store" }).then((response) =>
    response.text(),
  );
  return <p>not found {use(pending)}</p>;
}
