module.exports = function (source) {
  return source.replaceAll("color: red", "color: rgb(1, 2, 3)");
};
