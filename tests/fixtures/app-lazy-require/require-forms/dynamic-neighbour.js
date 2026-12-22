// A dynamic require(), which vite-plugin-commonjs maps to the files it may
// load, next to a hidden literal call. One of those files is named like the
// placeholder the hidden call gets, so the plugin generates that name.
export function loadDynamic(name) {
  return require("./dynamic/" + name);
}

export function conditionWithDynamicNeighbour() {
  return require("#condition").condition;
}
