"use client";

// Not in the Next.js fixture: a rendered client component imported before a
// side-effect-only client module whose stylesheet overrides its color.
import "./between-before.css";

export function BeforeComponent() {
  return <div>before client component</div>;
}
