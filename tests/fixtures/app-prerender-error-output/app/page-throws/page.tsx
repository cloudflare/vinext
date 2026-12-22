// A static page whose render throws. `next build` fails and logs
// `Error occurred prerendering page "/page-throws"` followed by the error.
export default function Page(): React.ReactNode {
  throw new Error("boom from page render");
}
