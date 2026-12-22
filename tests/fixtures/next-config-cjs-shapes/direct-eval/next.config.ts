// A CommonJS export assigned in a direct eval, which sees the module's scope.
eval('module.exports = { env: { SHAPE: "evaluated" } }');
