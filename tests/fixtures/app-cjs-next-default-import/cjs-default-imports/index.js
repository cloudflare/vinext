"use strict";
// Every next/* entry that is CommonJS with `__esModule` and a default export
// in Next.js, default-imported as `tsc` emits it with esModuleInterop.
var __importDefault =
  (this && this.__importDefault) ||
  function (mod) {
    return mod && mod.__esModule ? mod : { default: mod };
  };
Object.defineProperty(exports, "__esModule", { value: true });
exports.defaultImports = void 0;
const app_1 = __importDefault(require("next/app"));
const document_1 = __importDefault(require("next/document"));
const dynamic_1 = __importDefault(require("next/dynamic"));
const error_1 = __importDefault(require("next/error"));
const form_1 = __importDefault(require("next/form"));
const head_1 = __importDefault(require("next/head"));
const image_1 = __importDefault(require("next/image"));
const legacy_image_1 = __importDefault(require("next/legacy/image"));
const link_1 = __importDefault(require("next/link"));
const router_1 = __importDefault(require("next/router"));
const script_1 = __importDefault(require("next/script"));
exports.defaultImports = {
  "next/app": app_1.default,
  "next/document": document_1.default,
  "next/dynamic": dynamic_1.default,
  "next/error": error_1.default,
  "next/form": form_1.default,
  "next/head": head_1.default,
  "next/image": image_1.default,
  "next/legacy/image": legacy_image_1.default,
  "next/link": link_1.default,
  "next/router": router_1.default,
  "next/script": script_1.default,
};
