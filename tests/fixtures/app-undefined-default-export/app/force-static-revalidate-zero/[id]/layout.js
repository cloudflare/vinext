// force-static above suppresses the page's `revalidate = 0` bailout.
export const dynamic = "force-static";

export default function Layout({ children }) {
  return children;
}
