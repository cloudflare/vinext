import { runOutsideRequestScopes } from "vinext/shims/internal/als-registry";

export const dynamic = "force-dynamic";

function stackDepth(): number {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = Infinity;
  try {
    return new Error().stack?.split("\n").length ?? 0;
  } finally {
    Error.stackTraceLimit = limit;
  }
}

// Reports how many AsyncLocalStorage instances vinext holds for
// `runOutsideRequestScopes`, and how many stack frames that call nests. Neither
// should grow when a dev program reload re-evaluates the server modules.
export default function Page() {
  const registry = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("vinext.als.registry")
  ] as Set<unknown>;
  const exitNesting = runOutsideRequestScopes(stackDepth) - stackDepth();
  return (
    <>
      <p id="registry-size">{registry.size}</p>
      <p id="exit-nesting">{exitNesting}</p>
    </>
  );
}
