// A callable plugin export whose `default` is the real factory. Turbopack's
// loader calls `default` whenever it is set; the wrapper turns red into black.
const wrapper = require("../postcss-plugin.js").bind(null, { color: "black" });
wrapper.default = require("../postcss-plugin.js");
module.exports = wrapper;
