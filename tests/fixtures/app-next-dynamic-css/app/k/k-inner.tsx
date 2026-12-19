"use client";

import dynamic from "next/dynamic";
import { Suspense } from "react";
const KA = dynamic(() => import("./k-a"));

export default function KInner() {
  return (
    <Suspense>
      <KA />
    </Suspense>
  );
}
