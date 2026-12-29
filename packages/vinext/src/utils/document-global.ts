/**
 * Where browser code keeps state that duplicate module instances share: the
 * script's own `document`. Not `window` or `globalThis`, which always mean the
 * window the tab shows now. WebKit still settles some promises of a document
 * after the next one has replaced it, so its last renders would create their
 * state and contexts on the next document's window, and that document would
 * adopt them. A bare `document` stays the one the script was loaded in.
 *
 * On the server this is `globalThis`, also when an app polyfills `document`.
 */
export function getDocumentGlobal(): typeof globalThis {
  if (typeof window === "undefined") return globalThis;
  if (typeof document === "undefined") return window;
  // Boundary assertion: callers only read and write their own symbol keys.
  return document as unknown as typeof globalThis;
}
