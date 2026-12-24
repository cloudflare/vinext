// Reads, when it is evaluated, the color first.js's factory sets.
const color = globalThis.__postcssFactoryOrderColor ?? "maroon";

module.exports = () => ({
  postcssPlugin: "factory-order-second",
  Declaration: {
    color(decl) {
      if (decl.value === "red") decl.value = color;
    },
  },
});
