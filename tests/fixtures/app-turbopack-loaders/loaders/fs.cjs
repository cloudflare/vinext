const path = require("node:path");

module.exports = async function () {
  const file = path.join(path.dirname(this.resourcePath), "fs-data.txt");
  const buffer = await new Promise((resolve, reject) =>
    this.fs.readFile(file, (error, data) => (error ? reject(error) : resolve(data))),
  );
  const text = await new Promise((resolve, reject) =>
    this.fs.readFile(file, "utf8", (error, data) => (error ? reject(error) : resolve(data))),
  );
  const result = `Buffer read: ${Buffer.isBuffer(buffer) ? buffer.length : 0}, string read: '${text.trim()}'`;
  return `export default ${JSON.stringify(result)};`;
};
