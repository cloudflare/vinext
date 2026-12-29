"use client";

// Not in the Next.js fixture: a "use client" module imported only for its
// side effects whose stylesheet still applies to the route, as Turbopack lists
// the CSS of every client module a segment imports in its entryCSSFiles.
import "./client-sideeffect-styles.css";

// @ts-expect-error -- test global
if (typeof window !== "undefined") window.client_sideeffect_styles = true;
