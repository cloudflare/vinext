/**
 * The workspace root Next.js infers for a project: the directory Turbopack
 * treats as its root (`turbopack.root`) and file tracing starts from
 * (`outputFileTracingRoot`) when neither is configured.
 *
 * Ported from Next.js `findRootDirAndLockFiles`:
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/find-root.ts
 *
 * The outermost workspace marker (`pnpm-workspace.yaml`, `lerna.json`, a
 * package.json `workspaces` field) wins; without one, the outermost lockfile
 * does. The search never leaves the Git repository or worktree holding the
 * project and never reaches the home directory.
 */
import fs from "node:fs";
import { homedir } from "node:os";
import path, { toSlash } from "pathslash";

const LOCK_FILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];

// Dedicated workspace-root files. pnpm and Lerna declare the root this way.
const WORKSPACE_MARKERS = ["pnpm-workspace.yaml", "lerna.json"];

type RootCandidate = { path: string; isWorkspaceMarker: boolean };

type GitBoundary = { dir: string };

function toRealPath(target: string): string {
  try {
    return toSlash(fs.realpathSync.native(target));
  } catch {
    return target;
  }
}

// `homedir()` throws when it cannot determine a home directory, and returns an
// empty string on some platforms. An empty value would match every directory,
// so treat both as "no home directory".
function findHomeDir(): string | undefined {
  try {
    const home = homedir();
    return home ? toRealPath(toSlash(home)) : undefined;
  } catch {
    return undefined;
  }
}

function isAncestorOrSelf(ancestor: string, descendant: string): boolean {
  const relative = path.relative(ancestor, descendant);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function isStrictAncestor(ancestor: string, descendant: string): boolean {
  const relative = path.relative(ancestor, descendant);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Calls `match` on `cwd` and each ancestor until it returns a value. */
function findUp<T>(cwd: string, match: (dir: string) => T | undefined): T | undefined {
  let dir = path.resolve(cwd);
  for (;;) {
    const found = match(dir);
    if (found !== undefined) return found;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// A git worktree's `.git` is a file naming a git dir with a `commondir` file.
// A submodule's `.git` file names a git dir without one.
function isGitWorktree(dir: string, gitFile: string): boolean {
  let contents: string;
  try {
    contents = fs.readFileSync(gitFile, "utf8");
  } catch {
    return false;
  }
  const match = /^gitdir: (.+?)[\r\n]*$/s.exec(contents);
  if (!match) return false;
  return fs.existsSync(path.join(path.resolve(dir, match[1]), "commondir"));
}

// The first git repository or worktree above the project. A worktree may sit
// inside its parent repository, whose lockfiles don't belong to it.
function findGitBoundary(cwd: string): GitBoundary | undefined {
  const dir = findUp(cwd, (candidate) => {
    const gitPath = path.join(candidate, ".git");
    const isDirectory = fs.statSync(gitPath, { throwIfNoEntry: false })?.isDirectory();
    return isDirectory || isGitWorktree(candidate, gitPath) ? candidate : undefined;
  });
  return dir === undefined ? undefined : { dir: toRealPath(dir) };
}

// npm, Yarn, and Bun declare the root via a package.json `workspaces` field,
// which may be an array or an object (e.g. Yarn's `{ packages: [...] }`).
function hasWorkspacesField(packageJson: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(packageJson, "utf8")).workspaces != null;
  } catch {
    return false;
  }
}

// Next's `find-up` only accepts a file (`locate-path`'s default type), so a
// directory with a marker or lockfile name doesn't count.
function isFile(target: string): boolean {
  return fs.statSync(target, { throwIfNoEntry: false })?.isFile() ?? false;
}

function findWorkspaceMarker(dir: string): string | undefined {
  for (const name of WORKSPACE_MARKERS) {
    const markerPath = path.join(dir, name);
    // The first existing marker name decides, as in Next's callback: when it
    // isn't a file, `find-up` moves on to the parent directory.
    if (fs.existsSync(markerPath)) return isFile(markerPath) ? markerPath : undefined;
  }
  const packageJson = path.join(dir, "package.json");
  return hasWorkspacesField(packageJson) ? packageJson : undefined;
}

function findLockFile(dir: string): string | undefined {
  for (const name of LOCK_FILES) {
    const lockFile = path.join(dir, name);
    if (isFile(lockFile)) return lockFile;
  }
  return undefined;
}

function findNextRootCandidate(cwd: string): RootCandidate | undefined {
  // A workspace marker takes precedence over lockfiles, which can be included
  // in the application directory by accident.
  const marker = findUp(cwd, findWorkspaceMarker);
  if (marker) return { path: marker, isWorkspaceMarker: true };
  const lockFile = findUp(cwd, findLockFile);
  return lockFile ? { path: lockFile, isWorkspaceMarker: false } : undefined;
}

export function findWorkspaceRoot(projectDir: string): string {
  const cwd = path.resolve(projectDir);
  const initialCandidate = findNextRootCandidate(cwd);
  if (!initialCandidate) return cwd;

  const candidates = [initialCandidate.path];
  let foundWorkspaceMarker = initialCandidate.isWorkspaceMarker;
  for (;;) {
    const currentDir = path.dirname(candidates[candidates.length - 1]);
    const parentDir = path.dirname(currentDir);
    // Reached the filesystem root.
    if (parentDir === currentDir) break;

    const nextCandidate = findNextRootCandidate(parentDir);
    if (!nextCandidate) break;
    // The search finds markers all the way up, so a lockfile here means there
    // is no higher marker: nothing above can extend the root.
    if (foundWorkspaceMarker && !nextCandidate.isWorkspaceMarker) break;

    candidates.push(nextCandidate.path);
    foundWorkspaceMarker ||= nextCandidate.isWorkspaceMarker;
  }

  // Drop candidates that would push the root past a Git boundary or into the
  // home directory.
  const homeDir = findHomeDir();
  const gitBoundary = findGitBoundary(cwd);
  let rootDir = cwd;
  for (const candidate of candidates) {
    const dir = path.dirname(candidate);
    // The project's own directory is always a valid root, even when it is the
    // home directory.
    if (dir !== cwd) {
      const resolvedDir = toRealPath(dir);
      if (gitBoundary && isStrictAncestor(resolvedDir, gitBoundary.dir)) break;
      if (homeDir && isAncestorOrSelf(resolvedDir, homeDir)) break;
    }
    rootDir = dir;
  }
  return rootDir;
}
