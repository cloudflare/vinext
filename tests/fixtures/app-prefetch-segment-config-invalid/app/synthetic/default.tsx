// The children fallback of the `/synthetic/members` slot sub-route. Next.js
// doesn't analyse defaults as page entries, so this value is not checked.
export const prefetch = "allow-runtime";

export default function Default() {
  return <p>Synthetic children default</p>;
}
