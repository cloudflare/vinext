const fs = require("node:fs");
const path = require("node:path");

module.exports = async function () {
  const params = new URLSearchParams(this.resourceQuery.slice(1));
  if (params.has("callback")) {
    const callback = this.async();
    this.resolve(this.context, "./resolved-value.js", (error, result) => {
      if (error) return callback(error);
      callback(null, `export default ${JSON.stringify(path.basename(result))};`);
    });
    return;
  }
  const resolve = this.getResolve({});
  const result = await resolve(
    path.join(this.rootContext, "data"),
    params.has("absolute")
      ? path.join(this.rootContext, "data", params.get("absolute"))
      : `./${params.get("relative")}`,
  );
  this.addDependency(result);
  return fs.readFileSync(result, "utf8");
};
