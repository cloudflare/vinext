export { default } from "../data.txt" with { type: "text" };
export { default as bytes } from "../data.bin" with { type: "bytes" };
// The legacy `assert` keyword works the same.
export { default as asserted } from "../data.txt" assert { type: "text" };
