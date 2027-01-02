// A linked (workspace) package outside the app root and node_modules whose
// file has an export and a require(): vite-plugin-commonjs converts its
// require(), which keeps the exports map's `require` target.
const addon = require("dual-exports-native-addon");
export const loadedFromPackage = addon.LOADED_FROM_PACKAGE;
