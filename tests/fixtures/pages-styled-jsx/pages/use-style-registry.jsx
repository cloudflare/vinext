import { useStyleRegistry } from "styled-jsx";

// In Next.js the render's registry is outermost, so the page root's
// `useStyleRegistry()` returns it, and a rule added there reaches the head.
export default function Page() {
  const registry = useStyleRegistry();
  registry?.add({ id: "hook-rule", children: "em.jsx-hook-rule{color:maroon}" });
  return <em className="jsx-hook-rule">style registry hook</em>;
}
