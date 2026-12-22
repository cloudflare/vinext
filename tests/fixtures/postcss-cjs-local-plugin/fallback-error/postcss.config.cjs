// Loads only through vinext's CommonJS fallback, then throws while it is
// evaluated there.
require("./options.js");

throw new Error("config failed after loading its options");
