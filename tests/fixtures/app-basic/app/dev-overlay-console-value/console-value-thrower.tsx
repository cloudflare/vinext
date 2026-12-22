"use client";

import { useState } from "react";

// A plain value logged as console.error's second argument, then thrown in
// render: the console entry shows the formatted message, not the value, so
// React's report of the thrown value is a separate entry, as in Next.js.
const value = { code: "plain-thrown-value" };

export function ConsoleValueThrower() {
  const [shouldThrow, setShouldThrow] = useState(false);
  if (shouldThrow) throw value;
  return (
    <button
      data-testid="trigger-console-value-then-throw"
      onClick={() => {
        console.error("context", value);
        setShouldThrow(true);
      }}
    >
      Log a value, then throw it
    </button>
  );
}
