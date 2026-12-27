// A linked (workspace) package outside the app root: its `.cjs` file's
// require() keeps the `require` condition.
exports.linkedCondition = require("linked-dual").condition;
