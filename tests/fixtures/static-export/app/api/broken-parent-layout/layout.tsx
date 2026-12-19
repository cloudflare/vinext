// Throws while its module loads. Layouts take no part in an App Route:
// Next.js loads only the route module for the handlers below.
function readLayoutTitle(): string {
  throw new Error("layout module failed to load");
}

const title = readLayoutTitle();

export default function Layout({ children }: { children: React.ReactNode }) {
  return <section title={title}>{children}</section>;
}
