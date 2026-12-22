// A static Pages Router page whose render throws. The custom 500 page answers
// it, and `next build` fails.
export default function Page(): React.ReactNode {
  throw new Error("boom from pages render");
}
