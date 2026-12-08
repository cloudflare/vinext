/**
 * Next.js warns with NON_STANDARD_NODE_ENV in the `preAction` hook of its CLI
 * (packages/next/src/bin/next.ts at v16.4.6), from the NODE_ENV the user set
 * before the command's default fills it in. vinext prints the same warning
 * from `vinext start`/`vinext typegen` and, for dev, build and preview, from
 * the plugin when it is loaded by the Vite CLI. `vite preview` serves a build,
 * as `next start` does, so it is checked as `start`.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  NON_STANDARD_NODE_ENV,
  shouldWarnNonStandardNodeEnv,
  warnNonStandardNodeEnv,
} from "../packages/vinext/src/utils/non-standard-node-env.js";
import {
  getViteCliCommand,
  getViteCliInvocation,
  isViteCliInvocation,
} from "../packages/vinext/src/utils/vite-cli-invocation.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("NON_STANDARD_NODE_ENV", () => {
  it("is Next.js's message", () => {
    expect(NON_STANDARD_NODE_ENV).toBe(
      'You are using a non-standard "NODE_ENV" value in your environment. This creates inconsistencies in the project and is strongly advised against. Read more: https://nextjs.org/docs/messages/non-standard-node-env',
    );
  });

  it.each([
    // An unset NODE_ENV never warns: the command fills in its default.
    ["dev", undefined, false],
    ["build", undefined, false],
    ["start", undefined, false],
    ["build", "", false],
    // A value outside production, development and test warns for every command.
    ["dev", "staging", true],
    ["build", "staging", true],
    ["start", "staging", true],
    ["typegen", "Production", true],
    // A standard value warns only where it contradicts the command.
    ["build", "development", true],
    ["start", "development", true],
    ["dev", "development", false],
    ["typegen", "development", false],
    ["dev", "production", true],
    ["build", "production", false],
    ["start", "production", false],
    ["dev", "test", false],
    ["build", "test", false],
    ["start", "test", false],
  ] as const)("%s with NODE_ENV=%s warns: %s", (command, nodeEnv, expected) => {
    expect(shouldWarnNonStandardNodeEnv(command, nodeEnv)).toBe(expected);
  });

  it("prints the warning once, with Next.js's warn prefix", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warn.mockClear();

    warnNonStandardNodeEnv("build", "development");

    expect(warn).toHaveBeenCalledOnce();
    const [line] = warn.mock.calls[0] as [string];
    expect(line).toContain("⚠");
    expect(line.endsWith(` ${NON_STANDARD_NODE_ENV}`)).toBe(true);
  });

  it("prints nothing when NODE_ENV fits the command", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warn.mockClear();

    warnNonStandardNodeEnv("build", "production");
    warnNonStandardNodeEnv("dev", undefined);

    expect(warn).not.toHaveBeenCalled();
  });

  describe("vite preview, checked as next start", () => {
    const vite = "/project/node_modules/vite/bin/vite.js";

    it.each([
      [["node", vite, "preview"]],
      [["node", vite, "preview", "--port", "4173"]],
      [["node", vite, "--mode", "staging", "preview", "app"]],
      [["node", "/project/node_modules/.bin/vp", "preview"]],
      [["node", "/project/node_modules/.bin/vp", "exec", "vite", "preview"]],
    ])("recognizes %j as preview without a dev or build invocation", (argv) => {
      expect(getViteCliCommand(argv)).toBe("preview");
      // Preview loads no dev or build lifecycle (dotenv, NODE_ENV defaults).
      expect(getViteCliInvocation(argv)).toBeUndefined();
      expect(isViteCliInvocation("dev", argv)).toBe(false);
      expect(isViteCliInvocation("build", argv)).toBe(false);
    });

    it("keeps the dev and build commands", () => {
      expect(getViteCliCommand(["node", vite])).toBe("dev");
      expect(getViteCliCommand(["node", vite, "serve"])).toBe("dev");
      expect(getViteCliCommand(["node", vite, "build"])).toBe("build");
      expect(getViteCliCommand(["node", vite, "optimize"])).toBeUndefined();
      expect(getViteCliCommand(["node", "/project/cli.js", "preview"])).toBeUndefined();
    });

    it.each([
      ["development", true],
      ["staging", true],
      ["production", false],
      ["test", false],
      [undefined, false],
    ] as const)("warns for NODE_ENV=%s: %s", (nodeEnv, expected) => {
      expect(shouldWarnNonStandardNodeEnv("start", nodeEnv)).toBe(expected);
    });
  });
});
