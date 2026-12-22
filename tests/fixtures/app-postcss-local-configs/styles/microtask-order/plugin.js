// Queues a microtask when it is evaluated. Turbopack's loader calls the
// factory in the same turn as `require()`, so the factory runs first.
let order = "factory-first";
let called = false;
queueMicrotask(() => {
  if (!called) order = "microtask-first";
});

module.exports = () => {
  called = true;
  return {
    postcssPlugin: "microtask-order",
    Declaration: {
      color(decl) {
        if (decl.value === "red") decl.value = order === "factory-first" ? "khaki" : "brown";
      },
    },
  };
};
