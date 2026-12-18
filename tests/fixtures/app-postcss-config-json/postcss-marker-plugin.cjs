// Appends a marker rule to every stylesheet, so a test can tell whether
// postcss.config.json was loaded and its plugin options were passed.
module.exports = (options = {}) => ({
  postcssPlugin: "postcss-json-marker",
  Once(root, { Rule, Declaration }) {
    const { positive, infinite, notANumber, hex } = options.json5 ?? {};
    const json5 = positive === 1 && infinite === Infinity && Number.isNaN(notANumber) && hex === 16;
    const rule = new Rule({ selector: ".postcss-json-marker" });
    rule.append(new Declaration({ prop: "color", value: options.color ?? "unset" }));
    rule.append(new Declaration({ prop: "--json5-values", value: json5 ? "parsed" : "wrong" }));
    root.append(rule);
  },
});
module.exports.postcss = true;
