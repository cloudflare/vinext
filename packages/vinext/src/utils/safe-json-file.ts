import fs from "node:fs";

/**
 * Read and parse a JSON file, returning `null` if the file is missing,
 * unreadable, or contains invalid JSON. The parsed value is `unknown`: narrow
 * it with type guards before use.
 *
 * Pass `onError` to log/observe failures while still receiving `null`. The
 * callback is invoked for any thrown error from `readFileSync` or
 * `JSON.parse` (e.g. `ENOENT`, syntax errors).
 *
 */
export function readJsonFile(
  filePath: string,
  options?: { onError?: (err: unknown) => void },
): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch (err) {
    options?.onError?.(err);
    return null;
  }
}
