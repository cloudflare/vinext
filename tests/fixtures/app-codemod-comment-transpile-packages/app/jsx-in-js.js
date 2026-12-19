// JSX in a .js module; the error points at the comment in this source.
export function Legacy() {
  // @next-codemod-error check this JSX
  return <p>legacy</p>;
}
