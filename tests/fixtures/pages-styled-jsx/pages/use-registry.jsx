import { useStyleRegistry } from "styled-jsx";

// The public registry API reaches the framework's root registry during SSR.
export default function Page() {
  const registry = useStyleRegistry();
  if (typeof window === "undefined") {
    registry.add({ id: "manual", children: "h3{color:navy}" });
  }
  return <h3>{registry ? "has registry" : "no registry"}</h3>;
}
