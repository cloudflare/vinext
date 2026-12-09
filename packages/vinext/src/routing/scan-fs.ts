/**
 * Filesystem reads for one route scan, answered from directory listings.
 *
 * A route scan asks the same questions about the same folders many times:
 * every route walks the folders from `app/` down to its page for layouts,
 * templates, boundaries and slots, so a shared ancestor is probed once per
 * descendant route and once per convention name and page extension. Each
 * folder is read here at most once (`readdirSync` with file types), and every
 * later question about it (its subfolders, whether `layout.tsx` is in it) is a
 * lookup in that listing. Next.js resolves app convention files the same way,
 * from a folder's listing rather than one `existsSync` per candidate
 * (build/webpack/loaders/next-app-loader/index.ts:1131-1137,
 * lib/get-files-in-dir.ts:5-20).
 *
 * A scan reads the filesystem as it is at the start of the scan: listings are
 * never refreshed. Create a new instance per scan.
 */
import fs from "node:fs";
import path from "pathslash";

// Function properties, not methods: no implementation uses `this`, so
// `scanFs.readDir` can be passed around on its own.
export type ScanFs = {
  /**
   * The entries of `dir`, in the order `readdirSync` lists them. A missing
   * folder, or a path that is not a folder, lists nothing; any other read
   * error is thrown.
   */
  readDir: (dir: string) => readonly fs.Dirent[];
  /** Whether `dir` holds an entry `name` that exists (`fs.existsSync` of the joined path). */
  has: (dir: string, name: string) => boolean;
  /** `fs.existsSync(filePath)`. */
  exists: (filePath: string) => boolean;
};

type Listing = {
  entries: readonly fs.Dirent[];
  byName: ReadonlyMap<string, fs.Dirent>;
};

const EMPTY_LISTING: Listing = { entries: [], byName: new Map() };

/** A folder's listing; `null` when nothing is at `dir`. */
function readListing(dir: string): Listing | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // A folder that isn't there lists nothing, as the `existsSync` guard
    // before each read used to decide, and neither does a file. Any other
    // fault (EACCES, EMFILE, ...) is real and would otherwise drop routes for
    // the rest of the scan.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ENOTDIR") return EMPTY_LISTING;
    throw error;
  }
  return { entries, byName: new Map(entries.map((entry) => [entry.name, entry])) };
}

/**
 * A `ScanFs` for the folder tree under `root`. A folder under `root` is read
 * only when its parent lists it as a folder (or a symlink, which may point to
 * one), so asking about a folder that isn't there costs no filesystem call:
 * the parent's listing already says so. Symlinks are the one entry a listing
 * can't answer for: whether one exists depends on its target, so that is
 * asked once, with `existsSync`.
 */
export function createScanFs(root: string): ScanFs {
  const rootPrefix = root.endsWith("/") ? root : `${root}/`;
  const rootDir = root.endsWith("/") ? root.slice(0, -1) : root;
  const listings = new Map<string, Listing>();
  // Folders a read found nothing at, so `exists` answers the root (whose
  // parent the scan never lists) from the root's own read.
  const missing = new Set<string>();
  const existsByPath = new Map<string, boolean>();

  const isInsideRoot = (target: string): boolean => target.startsWith(rootPrefix);

  const listing = (dir: string): Listing => {
    let found = listings.get(dir);
    if (found) return found;
    if (isInsideRoot(dir) && !mayBeDirectory(dir)) {
      found = EMPTY_LISTING;
    } else {
      const read = readListing(dir);
      if (read === null) missing.add(dir);
      found = read ?? EMPTY_LISTING;
    }
    listings.set(dir, found);
    return found;
  };

  const mayBeDirectory = (dir: string): boolean => {
    const entry = listing(path.dirname(dir)).byName.get(path.basename(dir));
    return entry !== undefined && (entry.isDirectory() || entry.isSymbolicLink());
  };

  const has = (dir: string, name: string): boolean => {
    const entry = listing(dir).byName.get(name);
    if (entry === undefined) return false;
    if (!entry.isSymbolicLink()) return true;
    return existsOnce(path.join(dir, name));
  };

  const existsOnce = (target: string): boolean => {
    let found = existsByPath.get(target);
    if (found === undefined) {
      found = fs.existsSync(target);
      existsByPath.set(target, found);
    }
    return found;
  };

  const exists = (filePath: string): boolean => {
    if (isInsideRoot(filePath)) return has(path.dirname(filePath), path.basename(filePath));
    if (filePath !== rootDir) return existsOnce(filePath);
    listing(rootDir);
    return !missing.has(rootDir);
  };

  return { readDir: (dir) => listing(dir).entries, has, exists };
}

/** A `ScanFs` that reads the filesystem on every call, for lookups outside a scan. */
export const directScanFs: ScanFs = {
  readDir: (dir) => (readListing(dir) ?? EMPTY_LISTING).entries,
  has: (dir, name) => fs.existsSync(path.join(dir, name)),
  exists: (filePath) => fs.existsSync(filePath),
};
