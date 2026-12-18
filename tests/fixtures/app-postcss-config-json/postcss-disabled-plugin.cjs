// Listed with `false` options in postcss.config.json, so it must never run.
module.exports = () => {
  throw new Error("postcss-disabled-plugin must not be loaded");
};
module.exports.postcss = true;
