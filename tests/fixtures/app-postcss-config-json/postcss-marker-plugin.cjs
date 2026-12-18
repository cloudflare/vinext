// Appends a marker rule to every stylesheet, so a test can tell whether
// postcss.config.json was loaded and its plugin options were passed.
module.exports = (options = {}) => ({
  postcssPlugin: "postcss-json-marker",
  Once(root, { Rule, Declaration }) {
    const values = options.json5 ?? {};
    const { positive, infinite, notANumber, hex } = values;
    // "__proto__" is an own property in JSON5, not the object's prototype.
    const ownProto =
      Object.prototype.hasOwnProperty.call(values, "__proto__") &&
      Object.getPrototypeOf(values) === Object.prototype;
    const json5 =
      positive === 1 && infinite === Infinity && Number.isNaN(notANumber) && hex === 16 && ownProto;
    const rule = new Rule({ selector: ".postcss-json-marker" });
    rule.append(new Declaration({ prop: "color", value: options.color ?? "unset" }));
    rule.append(new Declaration({ prop: "--json5-values", value: json5 ? "parsed" : "wrong" }));
    root.append(rule);
  },
});
module.exports.postcss = true;
