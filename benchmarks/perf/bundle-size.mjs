#!/usr/bin/env node

import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { reportPerformanceSample } from "./report-sample.mjs";

const repositoryRoot = process.env.VINEXT_PERF_TARGET_ROOT ?? process.cwd();
const benchmarkDir = join(repositoryRoot, "benchmarks");
const framework = process.argv[2];
const target = process.argv[3] ?? "client";
// The Vite build manifest key of vinext's App Router browser entry.
const APP_BROWSER_ENTRY_KEY = "virtual:vinext-app-browser-entry";

if (framework !== "vinext" && framework !== "nextjs") {
  console.error(
    "Usage: node benchmarks/perf/bundle-size.mjs <vinext|nextjs> [client|client-entry|rsc-entry|server]",
  );
  process.exit(1);
}

if (!["client", "client-entry", "rsc-entry", "server"].includes(target)) {
  throw new Error(`Unknown bundle target: ${target}`);
}
if (framework === "nextjs" && target !== "client") {
  throw new Error(`Bundle target ${target} is only defined for vinext`);
}

const outputPath =
  framework === "nextjs"
    ? join(benchmarkDir, "nextjs", ".next", "static")
    : target === "client" || target === "client-entry"
      ? join(benchmarkDir, "vinext", "dist", "client")
      : target === "rsc-entry"
        ? join(benchmarkDir, "vinext", "dist", "server", "index.js")
        : join(benchmarkDir, "vinext", "dist", "server");

// Server output embeds the checkout's absolute path, so a base and a head checkout
// of the same commit at different paths would differ by a few bytes. Measure the
// output as if it had been built at one fixed root.
const checkoutRoot = await realpath(repositoryRoot);

function gzipSize(contents) {
  const text = typeof contents === "string" ? contents : contents.toString("utf8");
  return gzipSync(text.replaceAll(checkoutRoot, "/vinext-benchmark-root")).length;
}

async function gzipBundleSize(directory) {
  let gzipBytes = 0;
  let fileCount = 0;

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Bundle output may not contain symlinks: ${path}`);
    if (entry.isDirectory()) {
      const nested = await gzipBundleSize(path);
      gzipBytes += nested.gzipBytes;
      fileCount += nested.fileCount;
    } else if (/\.(?:js|css|mjs)$/.test(entry.name)) {
      gzipBytes += gzipSize(await readFile(path));
      fileCount += 1;
    }
  }

  return { gzipBytes, fileCount };
}

async function gzipClientEntryClosure(clientOutputPath) {
  const manifestPath = join(clientOutputPath, ".vite", "manifest.json");
  const resolvedClientOutputPath = await realpath(clientOutputPath);
  const manifestOutput = await lstat(manifestPath);
  if (!manifestOutput.isFile() || manifestOutput.isSymbolicLink()) {
    throw new Error(`Client manifest must be a regular file: ${manifestPath}`);
  }
  const resolvedManifestPath = await realpath(manifestPath);
  const manifestRelativePath = relative(resolvedClientOutputPath, resolvedManifestPath);
  if (manifestRelativePath.startsWith("..") || isAbsolute(manifestRelativePath)) {
    throw new Error(`Client manifest escapes the output directory: ${manifestPath}`);
  }
  const manifest = JSON.parse(await readFile(resolvedManifestPath, "utf8"));
  const entryKeys = Object.keys(manifest).filter((key) => manifest[key]?.isEntry === true);
  // The client build also emits entries the browser entry doesn't load, such
  // as the App Router client reference loaders, so measure the browser entry.
  const entryKey = entryKeys.includes(APP_BROWSER_ENTRY_KEY)
    ? APP_BROWSER_ENTRY_KEY
    : entryKeys.length === 1
      ? entryKeys[0]
      : undefined;
  if (entryKey === undefined) {
    throw new Error(`Expected one client entry in ${manifestPath}, found ${entryKeys.length}`);
  }

  let gzipBytes = 0;
  const visited = new Set();

  async function visit(key) {
    if (visited.has(key)) return;
    visited.add(key);

    const chunk = manifest[key];
    if (!chunk || typeof chunk.file !== "string") {
      throw new Error(`Client manifest entry ${JSON.stringify(key)} has no output file`);
    }

    const filePath = resolve(clientOutputPath, chunk.file);
    const relativePath = relative(clientOutputPath, filePath);
    if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
      throw new Error(`Client manifest file escapes the output directory: ${chunk.file}`);
    }
    const output = await lstat(filePath);
    if (!output.isFile() || output.isSymbolicLink()) {
      throw new Error(`Client entry output must be a regular file: ${filePath}`);
    }
    const resolvedFilePath = await realpath(filePath);
    const resolvedRelativePath = relative(resolvedClientOutputPath, resolvedFilePath);
    if (resolvedRelativePath.startsWith("..") || isAbsolute(resolvedRelativePath)) {
      throw new Error(`Client entry output escapes the output directory: ${chunk.file}`);
    }
    gzipBytes += gzipSize(await readFile(resolvedFilePath));

    for (const importedKey of chunk.imports ?? []) {
      await visit(importedKey);
    }
  }

  await visit(entryKey);
  return { gzipBytes, fileCount: visited.size };
}

async function gzipStaticEntryClosure(entryPath) {
  const requireFromTarget = createRequire(join(repositoryRoot, "package.json"));
  const vitePath = requireFromTarget.resolve("vite");
  const { parseAst } = await import(pathToFileURL(vitePath).href);
  const outputDirectory = dirname(entryPath);
  const resolvedOutputDirectory = await realpath(outputDirectory);
  let gzipBytes = 0;
  const visited = new Set();

  async function visit(filePath) {
    const output = await lstat(filePath);
    if (!output.isFile() || output.isSymbolicLink()) {
      throw new Error(`RSC entry output must be a regular file: ${filePath}`);
    }
    const resolvedFilePath = await realpath(filePath);
    const outputRelativePath = relative(resolvedOutputDirectory, resolvedFilePath);
    if (outputRelativePath.startsWith("..") || isAbsolute(outputRelativePath)) {
      throw new Error(`RSC entry import escapes the output directory: ${filePath}`);
    }
    if (visited.has(resolvedFilePath)) return;
    visited.add(resolvedFilePath);

    const source = await readFile(resolvedFilePath, "utf8");
    gzipBytes += gzipSize(source);
    const ast = parseAst(source);
    for (const statement of ast.body) {
      if (
        statement.type !== "ImportDeclaration" &&
        statement.type !== "ExportAllDeclaration" &&
        statement.type !== "ExportNamedDeclaration"
      ) {
        continue;
      }
      const specifier = statement.source?.value;
      if (typeof specifier !== "string" || !specifier.startsWith(".")) continue;
      await visit(resolve(dirname(filePath), specifier));
    }
  }

  await visit(entryPath);
  return { gzipBytes, fileCount: visited.size };
}

async function main() {
  const output = await lstat(outputPath).catch(() => null);
  if (output?.isSymbolicLink()) {
    throw new Error(`Bundle output may not be a symlink: ${outputPath}`);
  }
  const expectedType = target === "rsc-entry" ? "file" : "directory";
  if (
    !output ||
    (expectedType === "file" && !output.isFile()) ||
    (expectedType === "directory" && !output.isDirectory())
  ) {
    throw new Error(
      `Build output not found at ${outputPath}; run the production build scenario first`,
    );
  }
  const resolvedRoot = await realpath(repositoryRoot);
  const resolvedOutput = await realpath(outputPath);
  const outputRelativePath = relative(resolvedRoot, resolvedOutput);
  if (outputRelativePath.startsWith("..") || isAbsolute(outputRelativePath)) {
    throw new Error(`Bundle output escapes the benchmark checkout: ${outputPath}`);
  }

  const { gzipBytes, fileCount } =
    target === "rsc-entry"
      ? await gzipStaticEntryClosure(outputPath)
      : target === "client-entry"
        ? await gzipClientEntryClosure(outputPath)
        : await gzipBundleSize(outputPath);
  if (fileCount === 0) throw new Error(`No JavaScript or CSS found in ${outputPath}`);
  await reportPerformanceSample(gzipBytes);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
