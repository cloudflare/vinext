// Preload (`node --import`) that lets plain Node load vinext's TypeScript
// sources, which import each other under their built `.js` names: a relative
// `.js` import from a `.ts` module resolves to its `.ts` sibling when no `.js`
// file exists. Put it before preloads that remove module.registerHooks.
import fs from "node:fs";
import nodeModule from "node:module";
import { fileURLToPath } from "node:url";

nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file:") &&
      context.parentURL.endsWith(".ts")
    ) {
      const url = new URL(specifier, context.parentURL);
      const tsUrl = new URL(url.href.replace(/\.js$/, ".ts"));
      if (!fs.existsSync(fileURLToPath(url)) && fs.existsSync(fileURLToPath(tsUrl))) {
        return nextResolve(tsUrl.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
