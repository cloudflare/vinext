// Logs an error through the loader logger, which fails the module in Turbopack.
module.exports = function (source) {
  this.getLogger("logger-fixture").error("logged %s", "failure");
  return source;
};
