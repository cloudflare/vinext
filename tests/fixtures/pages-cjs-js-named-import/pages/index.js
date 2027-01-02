// Mirrors the project file of Next.js test/e2e/module-ids: a named import from
// a CommonJS `.js` file written `module.exports = { ... }`. The package has no
// "type" field, so the file is CommonJS, and `next build` (webpack and
// Turbopack) gives the named import its value.
import { foo } from "../module-with-long-name";

export default function Page() {
  return <p id="cjs-value">{foo}</p>;
}
