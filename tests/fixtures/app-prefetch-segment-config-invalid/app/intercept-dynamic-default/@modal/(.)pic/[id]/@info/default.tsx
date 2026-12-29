// Selected by the dynamic intercepting route `/intercept-dynamic-default/(.)pic/[id]`,
// though its owner `/intercept-dynamic-default` is static: Next's dev server
// parses it through that route's getStaticPaths and rejects this value.
export const prefetch = "allow-runtime";

export default function PicInfoDefault() {
  return null;
}
