// The layout renders only its @bar slot. The children branch still exists
// (photo/ and signal/ have pages), so the URLs only @bar has a page for, such
// as /first, need this default: Next.js strict route matching omits a matcher
// with a slot that has neither a page nor a default.
export default function ChildrenDefault() {
  return null;
}
