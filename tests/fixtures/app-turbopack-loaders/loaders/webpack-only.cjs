// A webpack() rule's loader: with a Turbopack config, it must never run on a module.
module.exports = function (source) {
  if (this.resourcePath) {
    throw new Error("a webpack() rule ran alongside turbopack.rules");
  }
  return source;
};
