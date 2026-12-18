// Appends a marker rule to every stylesheet, so a test can tell whether
// postcss.config.json was loaded and its plugin options were passed.
module.exports = (options = {}) => ({
  postcssPlugin: "postcss-json-marker",
  Once(root, { Rule, Declaration }) {
    const rule = new Rule({ selector: ".postcss-json-marker" });
    rule.append(new Declaration({ prop: "color", value: options.color ?? "unset" }));
    root.append(rule);
  },
});
module.exports.postcss = true;
