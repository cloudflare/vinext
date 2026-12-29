"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";

export function Tabs() {
  const tab = useSearchParams().get("tab") ?? "first";
  const [openedWith] = useState(tab);
  return (
    <>
      <button id="second" onClick={() => window.history.replaceState(null, "", "?tab=second")}>
        Second
      </button>
      <p>
        useSearchParams: <span id="now">{tab}</span>
      </p>
      <p>
        on the first render: <span id="first-render">{openedWith}</span>
      </p>
    </>
  );
}
