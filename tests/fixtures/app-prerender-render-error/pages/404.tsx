// The Pages Router 404 page, prerendered as the 404 document. Its render
// throws, and `next build` fails.
export default function Custom404(): React.ReactNode {
  throw new Error("boom from pages 404 render");
}
