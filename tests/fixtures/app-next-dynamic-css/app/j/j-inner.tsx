"use client";

import dynamic from "next/dynamic";
import { Suspense } from "react";
const JComponent = dynamic(() => import("./j-component"));

export default function JInner() {
  return (
    <Suspense>
      <JComponent />
    </Suspense>
  );
}
