// A transpiled ES module's CommonJS output: the plugin factory is the
// `default` export, so the loader has to unwrap it.
Object.defineProperty(exports, "__esModule", { value: true });
const plugin = () => ({
  postcssPlugin: "postcss-json-esmodule-marker",
  Once(root, { Rule, Declaration }) {
    const rule = new Rule({ selector: ".postcss-json-esmodule-marker" });
    rule.append(new Declaration({ prop: "color", value: "rgb(4, 5, 6)" }));
    root.append(rule);
  },
});
plugin.postcss = true;
exports.default = plugin;
