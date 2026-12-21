// vite-plugin-commonjs wraps each block it adds to a converted module in a
// pair of these marker comments.
const TAG = "[vite-plugin-commonjs]";

/** Opens the export facade the plugin appends after the module's code. */
export const EXPORT_FACADE_START = `/* ${TAG} export-statement-S */`;
/** Closes the export facade the plugin appends after the module's code. */
export const EXPORT_FACADE_END = `/* ${TAG} export-statement-E */`;

// The blocks the plugin prepends, in the order they end up: it prepends the
// hoisted imports first, then the `module` / `exports` polyfill, then the
// require-to-import rewrites, each at most once.
const PREPENDED_BLOCK_NAMES = ["import-require2import", "export-runtime", "import-hoist"];

/**
 * Opens the line vinext prepends to a converted module, ahead of the plugin's
 * blocks, for helpers captured before the module's code runs.
 */
export const HELPERS_BLOCK_START = "/* [vinext:commonjs] helpers-S */";
/**
 * Closes the line {@link HELPERS_BLOCK_START} opens. The line break after it
 * belongs to the block.
 */
export const HELPERS_BLOCK_END = "/* [vinext:commonjs] helpers-E */\n";

/**
 * Matches code that starts with a block the plugin prepends, or with vinext's
 * helpers line ahead of them.
 */
export const PREPENDED_BLOCK_START_RE =
  /^\/\* \[(?:vite-plugin-commonjs\] (?:import-require2import|export-runtime|import-hoist)|vinext:commonjs\] helpers)-S \*\//;

/**
 * End offset of the blocks vite-plugin-commonjs prepended to `code` (with
 * vinext's helpers line ahead of them, when there is one), or 0.
 * Only the plugin's own blocks count, in the order and number it generates
 * them, so a marker-like comment from the module's source is never taken for
 * one.
 */
export function commonJsPrependedBlocksEnd(code: string): number {
  let helpersEnd = 0;
  if (code.startsWith(HELPERS_BLOCK_START)) {
    const closeAt = code.indexOf(HELPERS_BLOCK_END);
    if (closeAt === -1) return 0;
    helpersEnd = closeAt + HELPERS_BLOCK_END.length;
  }
  let end = helpersEnd;
  for (const name of PREPENDED_BLOCK_NAMES) {
    if (!code.startsWith(`/* ${TAG} ${name}-S */`, end)) continue;
    const close = `/* ${TAG} ${name}-E */`;
    const closeAt = code.indexOf(close, end);
    if (closeAt === -1) break;
    end = closeAt + close.length;
  }
  // vinext adds its helpers line only ahead of the plugin's blocks.
  return end === helpersEnd && helpersEnd > 0 ? 0 : end;
}
