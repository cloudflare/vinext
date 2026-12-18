/**
 * The per-render styled-jsx collector of the Pages Router server.
 *
 * Every Pages render provides a collector (see server/pages-styled-jsx.ts).
 * On the server, modules compiled from `<style jsx>` render their styles
 * through `virtual:vinext-styled-jsx-style`, which creates the render's
 * styled-jsx registry in the collector the first time one renders, even in a
 * module loaded lazily during the render. Apps that never use styled-jsx never
 * load it: their collector stays empty.
 */
import { createContext, type ReactElement } from "react";

export type StyledJsxStyleSheetRegistry = {
  styles(options?: { nonce?: string }): ReactElement[];
  cssRules(): Array<[string, string]>;
  flush(): void;
};

export type StyledJsxCollector = { registry: StyledJsxStyleSheetRegistry | null };

export const StyledJsxCollectorContext = createContext<StyledJsxCollector | null>(null);
