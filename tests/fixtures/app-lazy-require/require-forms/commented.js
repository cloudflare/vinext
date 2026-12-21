// require() with a comment before its arguments, which vite-plugin-commonjs
// hoists like a plain call. The build's transform may print it without the
// comment first; either way the call stays lazy.
export function loadWithComment() {
  require /* comment */("../app/separate-file");
}

export function conditionWithComment() {
  return require /* comment */("#condition").condition;
}
