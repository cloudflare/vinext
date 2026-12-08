import { useStyleRegistry } from "styled-jsx";

export default function RegistryUser() {
  const registry = useStyleRegistry();
  if (typeof window === "undefined") {
    registry.add({ id: "lazy-manual", children: "h4{color:maroon}" });
  }
  return <h4>{registry ? "lazy has registry" : "lazy no registry"}</h4>;
}
