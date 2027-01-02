import { headers } from "next/headers";

// A path listed by generateStaticParams that reads a request header and
// throws when it is missing. In Next.js the headers() call interrupts the
// prerender and leaves the route dynamic (`ƒ`), so `next build` succeeds for
// it, as for a page without generateStaticParams.
export async function generateStaticParams(): Promise<{ slug: string }[]> {
  return [{ slug: "a" }];
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<React.ReactNode> {
  const { slug } = await params;
  const user = (await headers()).get("x-user");
  if (user === null) throw new Error(`boom from listed page after headers(): ${slug}`);
  return <p>{user}</p>;
}
