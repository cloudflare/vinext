// Ported from Next.js: test/e2e/config-schema-check/index.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/config-schema-check/index.test.ts
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vite-plus/test";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const NODE_MODULES_DIR = path.resolve(import.meta.dirname, "fixtures/app-basic/node_modules");

async function buildOutput(fixture: string, command = "build"): Promise<string> {
  const root = await createIsolatedFixture(
    path.resolve(import.meta.dirname, "fixtures", fixture),
    `vinext-${fixture}-`,
    undefined,
    NODE_MODULES_DIR,
  );
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, command], {
      cwd: root,
      env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return `${stdout}\n${stderr}`;
  } finally {
    removeIsolatedFixtureSync(root);
  }
}

describe("next.config.js schema validating - defaultConfig", () => {
  it("should validate against defaultConfig", async () => {
    const output = await buildOutput("config-schema-check-default");

    expect(output).not.toContain("Invalid next.config.js options detected");
  }, 120_000);
});

describe("next.config.js schema validating - invalid config", () => {
  it("should warn the invalid next config", async () => {
    const output = await buildOutput("config-schema-check-invalid");
    const warningTimes = output.split("badKey").length - 1;

    expect(output).toContain("Invalid next.config.js options detected");
    expect(output).toContain("badKey");
    // Next.js's deploy/build mode displays the warning once per build.
    expect(warningTimes).toBe(1);
    expect(output).toContain(
      "See more info here: https://nextjs.org/docs/messages/invalid-next-config",
    );
  }, 120_000);

  // Not from the Next.js test: `next typegen` loads the config with
  // loadConfig's default `silent: true` (packages/next/src/cli/next-typegen.ts),
  // so it doesn't validate it.
  it("does not warn from typegen", async () => {
    const output = await buildOutput("config-schema-check-invalid", "typegen");

    expect(output).toContain("Generated route types");
    expect(output).not.toContain("Invalid next.config.js options detected");
  }, 120_000);
});
