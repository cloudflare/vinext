// No default export: with force-static above, Next.js doesn't bail out for
// `revalidate = 0` and throws
// `The default export is not a React Component in "/force-static-revalidate-zero/[id]/page"`.
export const revalidate = 0;

export function generateStaticParams() {
  return [{ id: "1" }];
}
