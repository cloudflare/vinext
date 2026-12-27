// Selected on a dynamic route: Next's dev server parses it through
// getStaticPaths (collectSegments) and rejects this value.
export const prefetch = "allow-runtime";

export default function TeamDefault() {
  return null;
}
