// The same, importing the runtime with its file extension, which Next.js
// aliases like `styled-jsx/style` (server/require-hook.ts).
import _JSXStyle from "styled-jsx/style.js";
import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";

export default function PrecompiledStyledExtension() {
  return _jsxs("small", {
    className: "jsx-precompiled-extension",
    children: [
      _jsx(_JSXStyle, {
        id: "precompiled-extension",
        children: "small.jsx-precompiled-extension{color:sienna}",
      }),
      "precompiled styled-jsx with extension",
    ],
  });
}
