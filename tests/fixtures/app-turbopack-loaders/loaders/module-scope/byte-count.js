module.exports = function (content) {
  const result = Buffer.isBuffer(content)
    ? `Got a buffer of ${content.length} bytes`
    : "Didn't receive a buffer";
  return Buffer.from(`export default ${JSON.stringify(result)};`);
};
module.exports.raw = true;
