// Its factory sets the color second.js reads when it is evaluated.
module.exports = () => {
  globalThis.__postcssFactoryOrderColor = "lime";
  return { postcssPlugin: "factory-order-first" };
};
