// Serves several builds from the same output path in one Node process, as a
// test suite or programmatic caller that rebuilds in place does. Each build is
// copied over `outDir` in turn, served with startProdServer, and probed.
//
// Run with plain Node, not under Vitest: Vite's module runner links the built
// files itself and does not share Node's URL-keyed ESM cache.
//
// Usage: node serve-same-path-rebuilds.mjs <prod-server.js> <outDir> <build>...
// Prints one JSON array: { appStatus, pagesBuildId } per build.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const [prodServerPath, outDir, ...builds] = process.argv.slice(2);
const { startProdServer } = await import(pathToFileURL(prodServerPath).href);

const results = [];
for (const build of builds) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.cpSync(build, outDir, { recursive: true });
  const { server } = await startProdServer({
    port: 0,
    host: "127.0.0.1",
    outDir,
    noCompression: true,
    silent: true,
  });
  try {
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    const app = await fetch(new URL("/about", baseUrl));
    await app.text();
    const pages = await fetch(new URL("/legacy", baseUrl));
    const html = await pages.text();
    const pagesBuildId = /"buildId":"([^"]+)"/.exec(html)?.[1] ?? `status ${pages.status}`;
    results.push({ appStatus: app.status, pagesBuildId });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
process.stdout.write(JSON.stringify(results));
