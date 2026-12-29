// A metadata route whose default export throws while it prerenders. `next
// build` logs its prerender-error line, then the error.
export default function Icon(): Response {
  throw new Error("boom from metadata route render");
}
