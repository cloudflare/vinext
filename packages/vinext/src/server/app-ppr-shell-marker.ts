/**
 * The marker that ends a PPR fallback shell's stored document. A leaf module,
 * so the cache handlers can tell a path's own shell from its page without
 * importing the shell renderer.
 */
export const PPR_DYNAMIC_FALLBACK_SHELL_MARKER = "<!--vinext-ppr-dynamic-fallback-shell-->";

export function isAppPprDynamicFallbackShellHtml(html: string): boolean {
  // A shell's marker ends its document. A path's own shell shares its page's
  // keys, so a page that renders the same comment inside it is still a page.
  return html.endsWith(PPR_DYNAMIC_FALLBACK_SHELL_MARKER);
}
