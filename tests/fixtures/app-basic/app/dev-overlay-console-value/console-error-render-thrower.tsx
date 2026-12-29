"use client";

import { useState } from "react";

// An Error logged and then thrown in the same render: React reports the throw
// before the console report's microtask runs, and the overlay keeps one entry.
export function ConsoleErrorRenderThrower() {
  const [shouldThrow, setShouldThrow] = useState(false);
  if (shouldThrow) {
    const error = new Error("logged then thrown in render");
    console.error(error);
    throw error;
  }
  return (
    <button
      data-testid="trigger-console-error-then-throw-in-render"
      onClick={() => setShouldThrow(true)}
    >
      Log an Error, then throw it in render
    </button>
  );
}
