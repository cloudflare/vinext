// A nested slot of the intercepting route's layout renders with it, so
// Next.js analyses it.
export const prefetch = "allow-runtime";

export default function InterceptedItemInfo() {
  return <p>Intercepted item info</p>;
}
