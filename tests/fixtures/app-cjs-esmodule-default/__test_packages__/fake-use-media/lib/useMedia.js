"use strict";
// Same shape as use-media@1.5.0's lib/useMedia.js: TypeScript's CommonJS
// output, flagged with __esModule, with the hook as exports.default.
Object.defineProperty(exports, "__esModule", { value: true });
exports.useMedia = void 0;
function useMedia(query) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(max-width: " + query.maxWidth + "px)").matches;
}
exports.useMedia = useMedia;
exports.default = useMedia;
