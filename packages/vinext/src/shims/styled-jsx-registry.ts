/**
 * The styled-jsx runtime the Pages Router server renders with.
 *
 * Server modules compiled from `<style jsx>` import
 * `virtual:vinext-styled-jsx-registry`, which registers the registry pieces of
 * the styled-jsx copy their compiled `styled-jsx/style` import resolves to, so
 * the render's registry and the components share one React context. Apps that
 * never use styled-jsx never load it, and every render reads null.
 */
import type { ComponentType, ReactElement, ReactNode } from "react";

export type StyledJsxStyleSheetRegistry = {
  styles(options?: { nonce?: string }): ReactElement[];
  flush(): void;
};

export type StyledJsxRuntime = {
  StyleRegistry: ComponentType<{ registry?: StyledJsxStyleSheetRegistry; children?: ReactNode }>;
  createStyleRegistry: () => StyledJsxStyleSheetRegistry;
};

let styledJsxRuntime: StyledJsxRuntime | null = null;

export function registerStyledJsxRuntime(runtime: StyledJsxRuntime): void {
  styledJsxRuntime = runtime;
}

export function getStyledJsxRuntime(): StyledJsxRuntime | null {
  return styledJsxRuntime;
}
