// A nested slot's page renders in @outer's layout, so Next.js analyses it.
export const prefetch = "allow-runtime";

export default function InnerPage() {
  return <p>Inner nested slot page</p>;
}
