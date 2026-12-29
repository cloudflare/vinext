"use client";

// Not in the Next.js fixture: a rendered client component whose stylesheet a
// side-effect-only client module imported after it overrides.
import "./ordered-client.css";

export function OrderedComponent() {
  return <div>ordered client component</div>;
}
