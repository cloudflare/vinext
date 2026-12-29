// A page whose render throws under a force-static layout that also sets
// `revalidate = 0`. Next.js prerenders it, and `next build` fails.
export default function Page(): React.ReactNode {
  throw new Error("boom from force-static page with revalidate = 0");
}
