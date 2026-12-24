// The CommonJS config `vinext init` leaves when it adds "type": "module".
module.exports = {
  presets: [require.resolve("../babel-config-options/babel-preset-caller-target.cjs")],
};
