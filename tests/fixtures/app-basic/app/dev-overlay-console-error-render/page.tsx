"use client";

import { useEffect, useState } from "react";

// Logs the same console.error on every render, and renders three times. As in
// Next.js's capture-console-error-owner-stack test, the overlay shows it once.
export default function Page() {
  const [renders, setRenders] = useState(1);
  useEffect(() => {
    if (renders < 3) setRenders(renders + 1);
  }, [renders]);
  console.error("trigger an console.error in render");
  return <p data-testid="console-error-render-count">{renders}</p>;
}
