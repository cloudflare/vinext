// An ES module plugin whose exported factory has a `default` of its own.
// Turbopack's loader takes the module's `default` once: the exported factory,
// which applies the configured color, not its `default` (black).
import plugin from "../postcss-plugin.js";

const factory = (options) => plugin(options);
factory.default = () => plugin({ color: "black" });
export default factory;
