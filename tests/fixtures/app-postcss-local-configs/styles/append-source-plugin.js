// PostCSS plugin that appends a rule to the root it is given, recording the
// file the root comes from and PostCSS's `to` option. It shows which file each
// config run sees, and where a rule a plugin adds ends up.
const path = require("node:path");

const plugin = () => ({
  postcssPlugin: "test-append-source",
  OnceExit(root, { result, Rule, Declaration }) {
    const basename = (file) => JSON.stringify(file ? path.basename(file) : "none");
    root.append(
      new Rule({
        selector: ".dir4-appended",
        nodes: [
          new Declaration({ prop: "--from", value: basename(root.source?.input?.file) }),
          new Declaration({ prop: "--to", value: basename(result.opts.to) }),
        ],
      }),
    );
  },
});
plugin.postcss = true;
module.exports = plugin;
