import { Fragment, isValidElement } from "react";
import { getFontCss } from "vinext/shims/font-utils";

type FontOwners = Parameters<typeof getFontCss>[0];

const CLIENT_REFERENCE = Symbol.for("react.client.reference");

type ElementWithProps = { type: unknown; props: Record<string, unknown> };

/**
 * The stylesheet hrefs among the `<link>`s that
 * `import.meta.viteRsc.loadCss()` renders, reached through the function
 * components (async in dev) that @vitejs/plugin-rsc wraps them in, which read
 * nothing but their props.
 */
async function collectStylesheetHrefs(node: unknown, hrefs: string[]): Promise<void> {
  if (Array.isArray(node)) {
    for (const child of node) await collectStylesheetHrefs(child, hrefs);
    return;
  }
  if (!isValidElement(node)) return;
  const element = node as ElementWithProps;
  if (element.type === Fragment) return collectStylesheetHrefs(element.props.children, hrefs);
  if (element.type === "link") {
    if (element.props.rel === "stylesheet" && typeof element.props.href === "string") {
      hrefs.push(element.props.href);
    }
    return;
  }
  const type: unknown = element.type;
  if (
    typeof type === "function" &&
    (type as { $$typeof?: unknown }).$$typeof !== CLIENT_REFERENCE
  ) {
    await collectStylesheetHrefs(await (type as (props: unknown) => unknown)(element.props), hrefs);
  }
}

/**
 * The hrefs of the stylesheets of the server font CSS modules of `owners`
 * (see `plugins/font-css.ts`). A render hands them to `RouteFontsInsertion`,
 * which links them with the document's nonce, so a CSP that names the nonce
 * in `style-src` admits them after a client navigation too.
 */
export async function getFontStylesheets(owners: FontOwners): Promise<string[]> {
  const hrefs: string[] = [];
  for (const node of await getFontCss(owners)) await collectStylesheetHrefs(node, hrefs);
  return [...new Set(hrefs)];
}
