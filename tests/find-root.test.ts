// Ported from Next.js: packages/next/src/lib/find-root.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/find-root.test.ts
//
// These tests build directory layouts of workspace markers and lockfiles,
// which is what the helper reads; there is no app to build.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toSlash } from "pathslash";

const homedir = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    default: actual,
    homedir: () => homedir.value ?? actual.homedir(),
  };
});

const { findWorkspaceRoot } = await import("../packages/vinext/src/utils/find-root.js");

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-find-root-"));
  temporaryDirectories.push(directory);
  // macOS resolves /var to /private/var, which the boundary checks resolve.
  return fsp.realpath(directory);
}

async function writePackageLock(directory: string): Promise<void> {
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, "package.json"), '{"name":"test"}');
  await fsp.writeFile(path.join(directory, "package-lock.json"), '{"lockfileVersion":3}');
}

function canonical(directory: string): string {
  return toSlash(directory);
}

afterEach(async () => {
  homedir.value = undefined;
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fsp.rm(directory, { recursive: true, force: true })),
  );
});

describe("findWorkspaceRoot", () => {
  it("uses the project directory when nothing marks a root", async () => {
    const app = path.join(await temporaryDirectory(), "app");
    await fsp.mkdir(app, { recursive: true });

    expect(findWorkspaceRoot(app)).toBe(canonical(app));
  });

  it("selects the outermost lockfile", async () => {
    const workspace = path.join(await temporaryDirectory(), "workspace");
    const app = path.join(workspace, "apps", "web");
    await writePackageLock(workspace);
    await writePackageLock(app);

    expect(findWorkspaceRoot(app)).toBe(canonical(workspace));
  });

  it("prefers a workspace marker to a lockfile above it", async () => {
    const directory = await temporaryDirectory();
    const workspace = path.join(directory, "workspace");
    const app = path.join(workspace, "apps", "web");
    await writePackageLock(directory);
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.writeFile(path.join(workspace, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    await writePackageLock(app);

    expect(findWorkspaceRoot(app)).toBe(canonical(workspace));
  });

  it("keeps the outermost workspace marker across levels", async () => {
    const workspace = path.join(await temporaryDirectory(), "workspace");
    const middle = path.join(workspace, "packages");
    const nestedWorkspace = path.join(middle, "nested");
    const app = path.join(nestedWorkspace, "app");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.writeFile(path.join(workspace, "pnpm-workspace.yaml"), "packages: []");
    await writePackageLock(middle);
    await fsp.mkdir(nestedWorkspace, { recursive: true });
    await fsp.writeFile(path.join(nestedWorkspace, "lerna.json"), '{"packages":[]}');
    await writePackageLock(app);

    expect(findWorkspaceRoot(app)).toBe(canonical(workspace));
  });

  // Next's compiled find-up only accepts files (locate-path's default type).
  it("ignores directories named like a workspace marker or lockfile", async () => {
    const workspace = path.join(await temporaryDirectory(), "workspace");
    const app = path.join(workspace, "apps", "web");
    await writePackageLock(app);
    await fsp.mkdir(path.join(workspace, "pnpm-workspace.yaml"));
    await fsp.mkdir(path.join(workspace, "package-lock.json"));

    expect(findWorkspaceRoot(app)).toBe(canonical(app));
  });

  it("reads a package.json workspaces field as a marker", async () => {
    const workspace = path.join(await temporaryDirectory(), "workspace");
    const app = path.join(workspace, "apps", "web");
    await fsp.mkdir(app, { recursive: true });
    await fsp.writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({ workspaces: { packages: ["apps/*"] } }),
    );

    expect(findWorkspaceRoot(app)).toBe(canonical(workspace));
  });

  it("does not leave a Git repository", async () => {
    const directory = await temporaryDirectory();
    const repository = path.join(directory, "repository");
    const app = path.join(repository, "app");
    await writePackageLock(directory);
    await writePackageLock(repository);
    await fsp.mkdir(path.join(repository, ".git"), { recursive: true });
    await fsp.mkdir(app, { recursive: true });

    expect(findWorkspaceRoot(app)).toBe(canonical(repository));
  });

  it("uses the project when the only lockfile is outside its Git repository", async () => {
    const directory = await temporaryDirectory();
    const repository = path.join(directory, "repository");
    const app = path.join(repository, "app");
    await writePackageLock(directory);
    await fsp.mkdir(path.join(repository, ".git"), { recursive: true });
    await fsp.mkdir(app, { recursive: true });

    expect(findWorkspaceRoot(app)).toBe(canonical(app));
  });

  it("does not leave a Git worktree", async () => {
    const directory = await temporaryDirectory();
    const worktree = path.join(directory, "worktree");
    const gitDirectory = path.join(directory, "repo", ".git", "worktrees", "test");
    const app = path.join(worktree, "app");
    await writePackageLock(directory);
    await writePackageLock(worktree);
    await fsp.mkdir(app, { recursive: true });
    await fsp.mkdir(gitDirectory, { recursive: true });
    await fsp.writeFile(path.join(gitDirectory, "commondir"), "../..");
    await fsp.writeFile(path.join(worktree, ".git"), `gitdir: ${gitDirectory}`);

    expect(findWorkspaceRoot(app)).toBe(canonical(worktree));
  });

  it("escapes a Git submodule to the parent repository", async () => {
    const repository = path.join(await temporaryDirectory(), "repository");
    const submodule = path.join(repository, "submodule");
    const app = path.join(submodule, "app");
    await writePackageLock(repository);
    await writePackageLock(submodule);
    await fsp.mkdir(path.join(repository, ".git", "modules", "submodule"), { recursive: true });
    await fsp.mkdir(app, { recursive: true });
    await fsp.writeFile(path.join(submodule, ".git"), "gitdir: ../.git/modules/submodule");

    expect(findWorkspaceRoot(app)).toBe(canonical(repository));
  });

  it("does not infer the home directory as the root", async () => {
    const home = path.join(await temporaryDirectory(), "home");
    const app = path.join(home, "app");
    homedir.value = home;
    await writePackageLock(home);
    await writePackageLock(app);

    expect(findWorkspaceRoot(app)).toBe(canonical(app));
  });

  it("allows the home directory when the project is there", async () => {
    const directory = await temporaryDirectory();
    const home = path.join(directory, "home");
    homedir.value = home;
    await writePackageLock(directory);
    await writePackageLock(home);

    expect(findWorkspaceRoot(home)).toBe(canonical(home));
  });
});
