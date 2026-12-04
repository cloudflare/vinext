module.exports = function (content) {
  if (!content.includes("untransformed")) throw new Error("loader matched multiple times");
  return `export default ${JSON.stringify(this.getOptions().value)};`;
};
