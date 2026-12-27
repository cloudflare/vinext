// A minimal stand-in for styled-components' ServerStyleSheet: styled
// components register their CSS into the sheet's context while the app renders,
// and the document reads it back after ctx.renderPage() returns.
import React, { createContext, useContext } from "react";

type Sheet = { rules: string[] };
const SheetContext = createContext<Sheet | null>(null);

export class ServerStyleSheet {
  private sheet: Sheet = { rules: [] };
  private sealed = false;
  collectStyles(children: React.ReactNode) {
    if (this.sealed) throw new Error("sheet is sealed");
    return <SheetContext.Provider value={this.sheet}>{children}</SheetContext.Provider>;
  }
  getStyleElement() {
    return <style data-styled="active">{this.sheet.rules.join("")}</style>;
  }
  seal() {
    this.sealed = true;
  }
}

export function styled(className: string, css: string) {
  return function Styled({ children }: { children?: React.ReactNode }) {
    const sheet = useContext(SheetContext);
    if (sheet && !sheet.rules.includes(css)) sheet.rules.push(css);
    return <div className={className}>{children}</div>;
  };
}
