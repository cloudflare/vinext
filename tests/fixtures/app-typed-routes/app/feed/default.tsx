// /feed/profile only has a page in @modal. Next.js strict route matching
// fails the build for a slot with neither a page nor a default for a URL.
export default function ChildrenDefault() {
  return null;
}
