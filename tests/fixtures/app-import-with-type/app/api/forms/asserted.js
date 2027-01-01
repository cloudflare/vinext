// The legacy `assert` keyword works as `with` does. Nothing else in this
// module has an attribute clause, so the code filter must match it alone.
export { default } from "../data.txt" assert { type: "text" };
export { default as bytes } from "../data.bin" assert { type: "bytes" };
