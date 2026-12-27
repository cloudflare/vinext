export const dynamic = "force-dynamic";

// Reports how many AsyncLocalStorage instances vinext has enrolled for
// `runOutsideRequestScopes`. Re-evaluating the server modules on a dev program
// reload should not grow this number.
export default function Page() {
  const registry = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("vinext.als.registry")
  ] as Set<unknown>;
  return <p id="registry-size">{registry.size}</p>;
}
