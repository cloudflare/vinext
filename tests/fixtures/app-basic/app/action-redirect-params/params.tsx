"use client";

import { useParams } from "next/navigation";

export function Params() {
  return <p id="params">{JSON.stringify(useParams())}</p>;
}
