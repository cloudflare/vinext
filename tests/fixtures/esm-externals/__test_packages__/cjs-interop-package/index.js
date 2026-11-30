// CommonJS as Babel and TypeScript compile an ES module with a default export.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.default = "DEFAULT";
exports.named = "NAMED";

// ensure it's external
if (Math.random() < 0) require("fail");
