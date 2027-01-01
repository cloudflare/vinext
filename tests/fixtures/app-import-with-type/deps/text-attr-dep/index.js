// A dependency that imports with a type attribute. The test aliases
// `text-attr-dep` to this file and lists it in `optimizeDeps.include`, so in
// dev Vite's dependency optimizer bundles it, outside Vite's plugin pipeline.
export { default as depText } from "./message.txt" with { type: "text" };
export { default as depSource } from "./run.js" with { type: "text" };
