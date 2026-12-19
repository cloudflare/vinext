"use client";

import dynamic from "next/dynamic";
import { Suspense } from "react";

const Component = dynamic(() => import("./component"));
const SharedComponent = dynamic(() => import("../../src/components/shared-dynamic-component"));

export default function Inner() {
  return (
    <Suspense>
      <Component />
      <SharedComponent />
    </Suspense>
  );
}
