# client-reference-dedup-internals

`fake-widget-lib` exports only `"."`. Its root entry is a server-safe module
that renders `InternalButton`, a `"use client"` component in
`internal/button.js` that the root does not re-export. With
`experimental.clientReferenceDedup`, the browser must still load
`InternalButton` from its own file, not from the package root.
