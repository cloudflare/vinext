const relay = require("./relay.config");

module.exports = {
  compiler: {
    relay,
  },
  transpilePackages: ["relay-transpiled-lib"],
};
