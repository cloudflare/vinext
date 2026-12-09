// `this.importModule(request, callback)` and
// `this.importModule(request, options, callback)` (webpack 5's callback forms),
// then a module that imports a `type: "asset"` file.
module.exports = function () {
  const callback = this.async();
  this.importModule("../config-data.mjs", (error, configModule) => {
    if (error) return callback(error);
    this.importModule("alias-data", { publicPath: "/" }, (optionsError, aliasModule) => {
      if (optionsError) return callback(optionsError);
      this.importModule("../asset-url.mjs").then((assetModule) => {
        callback(
          null,
          `export const viaCallback = ${JSON.stringify(configModule.default.mjsTitle)};\n` +
            `export const viaCallbackOptions = ${JSON.stringify(aliasModule.aliasValue)};\n` +
            `export const assetUrl = ${JSON.stringify(assetModule.default)};\n`,
        );
      }, callback);
    });
  });
};
