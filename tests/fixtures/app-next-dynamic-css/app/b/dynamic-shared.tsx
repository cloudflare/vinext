"use client";

import dynamic from "next/dynamic";

const SharedComponent = dynamic(() => import("./shared-component"));

export default function DynamicShared() {
  return <SharedComponent />;
}
