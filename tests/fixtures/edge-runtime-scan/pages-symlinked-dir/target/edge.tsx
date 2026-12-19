// Reached only through the `pages/linked` symlink, which route discovery
// doesn't follow, so this isn't a page.
export const config = { runtime: "edge" };

export default function Page() {
  return <p>Page</p>;
}
