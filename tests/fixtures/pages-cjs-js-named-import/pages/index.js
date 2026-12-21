// Mirrors Next.js test/e2e/module-ids: named imports from CommonJS `.js` files
// (`module.exports = { ... }`), one in the project and one in a fixture-local
// node_modules directory without a package.json of its own. The package has
// no "type" field, so both files are CommonJS, and `next build` (webpack and
// Turbopack) gives the named imports their values.
import { foo } from "../module-with-long-name";
import { bar } from "../node_modules/external-module-with-long-name";

export default function Page() {
  return (
    <>
      <p id="cjs-value">{foo}</p>
      <p id="node-modules-cjs-value">{bar}</p>
    </>
  );
}
