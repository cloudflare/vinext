// A linked (workspace) CommonJS package outside the app root and node_modules:
// requires the addon, so its exports map's extensionless `require` target is
// selected.
module.exports = require("extensionless-native-addon");
