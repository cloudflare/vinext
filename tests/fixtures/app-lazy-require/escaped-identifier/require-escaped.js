// require() spelled with a unicode escape, which vite-plugin-commonjs hoists
// like a plain call. The build's transform may print it unescaped first;
// either way the call stays lazy. Kept out of formatting, which unescapes it.
export function loadWithEscape() {
  req\u0075ire("../app/separate-file");
}

export function conditionWithEscape() {
  return req\u0075ire("#condition").condition;
}
