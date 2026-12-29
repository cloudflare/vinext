// The intercepting route's own slot renders with it, so the intercept
// renders dynamically.
export const dynamic = "force-dynamic";

export default function InterceptedShotInfo() {
  return <p>intercepted shot info</p>;
}
