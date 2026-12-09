// `key: value` lines to JSON.
module.exports = function (source) {
  const entries = source
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(": "));
  return JSON.stringify(Object.fromEntries(entries));
};
