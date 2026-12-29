// The slot has a page on its only route, so no loader tree selects this
// default and a Next.js build never parses it.
export const prefetch = "allow-runtime";

export default function TeamDefault() {
  return null;
}
