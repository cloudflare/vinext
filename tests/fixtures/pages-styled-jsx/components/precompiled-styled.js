// A component as a library publishes it: already compiled from `<style jsx>`,
// so it imports `styled-jsx/style` itself and has no `<style jsx>` left for
// vinext's styled-jsx transform to compile.
import _JSXStyle from "styled-jsx/style";
import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";

export default function PrecompiledStyled() {
  return _jsxs("strong", {
    className: "jsx-precompiled",
    children: [
      _jsx(_JSXStyle, { id: "precompiled", children: "strong.jsx-precompiled{color:olive}" }),
      "precompiled styled-jsx",
    ],
  });
}
