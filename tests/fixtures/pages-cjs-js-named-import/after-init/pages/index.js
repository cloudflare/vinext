// The parent fixture after `vinext init`, which adds "type": "module" to
// package.json: the CommonJS `.js` files keep their extension.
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
