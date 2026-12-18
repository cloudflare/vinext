// Listed with `true` in postcss.config.json: Turbopack calls the factory with
// `true` itself, so record what it receives.
module.exports = (options) => ({
  postcssPlugin: "postcss-json-true-marker",
  Once(root, { Rule, Declaration }) {
    const rule = new Rule({ selector: ".postcss-json-true-marker" });
    rule.append(new Declaration({ prop: "--options", value: String(options) }));
    root.append(rule);
  },
});
module.exports.postcss = true;
