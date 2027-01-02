// Mirrors Next.js's test/lib/gate/load-config-child.js: the Next.js test runner
// spawns it in a fixture directory to resolve the fixture's real next.config for
// a config-dependent `gate(...)` condition.
//
// Usage: node next-gate-load-config-child.cjs <dir> <phase>
const MARKER = "__NEXT_GATE_RESOLVED_CONFIG__";

function requireConfigLoader(dir) {
  try {
    return require(require.resolve("next/dist/server/config", { paths: [dir] }));
  } catch {
    return require("next/dist/server/config");
  }
}

async function main() {
  const [dir, phase] = process.argv.slice(2);
  const loadConfig = requireConfigLoader(dir).default;
  const config = await loadConfig(phase, dir, { silent: true });
  process.stdout.write(MARKER + JSON.stringify({ cacheComponents: config.cacheComponents }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
