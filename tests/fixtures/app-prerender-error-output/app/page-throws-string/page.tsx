// A static page that throws a string. `next build` logs
// `Error occurred prerendering page "/page-throws-string"` and the value as an
// Error.
export default function Page(): React.ReactNode {
  // oxlint-disable-next-line no-throw-literal -- a thrown non-Error is what this page tests
  throw "boom string from page render";
}
