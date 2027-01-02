// A CommonJS dependency require()s a "type": "module" package whose exports
// map has distinct `import` and `require` targets, so Node (and next dev)
// selects the `.cjs` `require` target.
import target from "dual-exports-module-scope-wrapper";

export const dynamic = "force-dynamic";

export default function Page() {
  const props = {
    target: typeof target === "function" ? target() : target,
    optionalDependency: target.optionalDependency,
  };
  return <p id="props">{JSON.stringify(props)}</p>;
}
