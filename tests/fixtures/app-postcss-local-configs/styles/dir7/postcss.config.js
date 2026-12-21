// Removes every comment, important ones included, and applies the shared
// color plugin.
module.exports = {
  plugins: [
    require("../postcss-plugin.js")({ color: "olive" }),
    {
      postcssPlugin: "test-remove-comments",
      OnceExit(root) {
        root.walkComments((comment) => {
          comment.remove();
        });
      },
    },
  ],
};
