// A static page (explicit force-static) whose render throws. `next build` fails.
export const dynamic = "force-static";

export default function Page(): React.ReactNode {
  throw new Error("boom from force-static page render");
}
