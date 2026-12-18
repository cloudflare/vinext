// What a package that ships precompiled styled-jsx looks like: it imports
// styled-jsx's runtime itself instead of going through the compiler.
import JSXStyle from "styled-jsx/style";
import { createElement } from "react";

export default function PrecompiledButton() {
  return createElement(
    "button",
    { className: "jsx-451104437" },
    "precompiled",
    createElement(JSXStyle, { id: "451104437" }, ".jsx-451104437{color:cyan;}"),
  );
}
