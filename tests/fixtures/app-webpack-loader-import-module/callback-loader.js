// `this.importModule(request, callback)` and
// `this.importModule(request, options, callback)` (webpack 5's callback forms).
module.exports = function () {
  const callback = this.async()
  this.importModule('../config-data.mjs', (error, configModule) => {
    if (error) return callback(error)
    this.importModule('alias-data', { publicPath: '/' }, (optionsError, aliasModule) => {
      if (optionsError) return callback(optionsError)
      callback(
        null,
        `export const viaCallback = ${JSON.stringify(configModule.default.mjsTitle)};\n` +
          `export const viaCallbackOptions = ${JSON.stringify(aliasModule.aliasValue)};\n`
      )
    })
  })
}
