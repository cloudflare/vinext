// A page without segment config whose render throws, beside a slot that
// renders only its default. Next.js prerenders it, and `next build` fails.
export default function Page(): React.ReactNode {
  throw new Error("boom from page beside a default-only force-dynamic slot");
}
