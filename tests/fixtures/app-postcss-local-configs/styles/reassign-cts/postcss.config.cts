// A `.cts` config that reassigns the CommonJS wrapper's parameters, which
// are writable.
const plugin = require("../postcss-plugin.js");

require = () => {
  throw new Error("replaced require");
};
__filename = "replaced";
__dirname = "replaced";
exports = module.exports = { plugins: [plugin({ color: "sienna" })] };
module = null;
