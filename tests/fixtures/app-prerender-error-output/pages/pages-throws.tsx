// A static Pages Router page whose render throws. `next build` fails and logs
// `Error occurred prerendering page "/pages-throws"` followed by the error.
export default function Page(): React.ReactNode {
  throw new Error("boom from pages render");
}
