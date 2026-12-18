/**
 * The per-render styled-jsx collector of the Pages Router server.
 *
 * Every Pages render provides a collector (see server/pages-styled-jsx.ts).
 * On the server, modules compiled from `<style jsx>` render their styles
 * through `virtual:vinext-styled-jsx-style`, which creates the render's
 * styled-jsx registry in the collector the first time one renders, even in a
 * module loaded lazily during the render. An element inside a `StyleRegistry`
 * of the app's own registers there instead, and that registry joins the
 * collector: in Next.js, the render's registry is outermost, so the app's
 * nested `StyleRegistry` reuses it. Apps that never use styled-jsx never load
 * it: their collector stays empty.
 */
import { createContext, type ReactElement } from "react";

export type StyledJsxStyleSheetRegistry = {
  styles(options?: { nonce?: string }): ReactElement[];
  cssRules(): Array<[string, string]>;
  flush(): void;
};

export type StyledJsxCollector = {
  /** The registry vinext created for the render, once an element needed it. */
  registry: StyledJsxStyleSheetRegistry | null;
  /** Every registry the render's styled-jsx elements registered in. */
  registries: Set<StyledJsxStyleSheetRegistry>;
};

export const StyledJsxCollectorContext = createContext<StyledJsxCollector | null>(null);
