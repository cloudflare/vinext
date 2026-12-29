"use client";

// Not in the Next.js fixture: a rendered client component imported after a
// side-effect-only client module whose background color it overrides.
import "./between-after.css";

export function AfterComponent() {
  return <div>after client component</div>;
}
