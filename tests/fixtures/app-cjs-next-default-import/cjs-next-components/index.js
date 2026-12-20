"use strict";
// A CommonJS package as `tsc` emits it for `import X from "next/..."` with
// esModuleInterop, the shape of packages such as next-runtime-env. Next.js'
// own next/* entries are CommonJS with `__esModule` set, so `.default` is the
// component, and a Server Component can render it.
var __importDefault =
  (this && this.__importDefault) ||
  function (mod) {
    return mod && mod.__esModule ? mod : { default: mod };
  };
Object.defineProperty(exports, "__esModule", { value: true });
exports.CjsForm = exports.CjsImage = exports.CjsLink = exports.EnvScript = void 0;
const jsx_runtime_1 = require("react/jsx-runtime");
const script_1 = __importDefault(require("next/script"));
const link_1 = __importDefault(require("next/link"));
const image_1 = __importDefault(require("next/image"));
const form_1 = __importDefault(require("next/form"));
const EnvScript = ({ env }) =>
  (0, jsx_runtime_1.jsx)(script_1.default, {
    id: "cjs-env-script",
    strategy: "beforeInteractive",
    dangerouslySetInnerHTML: { __html: "window.__CJS_ENV = " + JSON.stringify(env) },
  });
exports.EnvScript = EnvScript;
const CjsLink = () =>
  (0, jsx_runtime_1.jsx)(link_1.default, { href: "/about", id: "cjs-link", children: "About" });
exports.CjsLink = CjsLink;
const CjsImage = () =>
  (0, jsx_runtime_1.jsx)(image_1.default, {
    src: "/logo.png",
    alt: "Logo",
    width: 16,
    height: 16,
    unoptimized: true,
    id: "cjs-image",
  });
exports.CjsImage = CjsImage;
const CjsForm = () =>
  (0, jsx_runtime_1.jsx)(form_1.default, { action: "/search", id: "cjs-form", children: null });
exports.CjsForm = CjsForm;
