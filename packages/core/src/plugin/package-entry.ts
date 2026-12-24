/** Shared package root entry resolver used by library/plugin and release staging. */
import fs from "node:fs";
import path from "node:path";

const ROOT_EXPORT_CONDITIONS = new Set(["node", "node-addons", "import", "module-sync", "default"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `candidateReal` resolves strictly inside `rootReal`. */
export function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function selectRootCondition(value: unknown): string | null | undefined {
  if (typeof value === "string") {
    if (!value.startsWith("./")) return null;
    const segments = value.slice(2).split("/");
    return segments.some((s) => s === "." || s === ".." || s === "node_modules") ? null : value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    let sawNull = false;
    for (const item of value) {
      const hit = selectRootCondition(item);
      if (typeof hit === "string") return hit;
      if (hit === null) sawNull = true;
    }
    return sawNull ? null : undefined;
  }
  if (!isRecord(value)) return null;
  for (const [key, nested] of Object.entries(value)) {
    if (!ROOT_EXPORT_CONDITIONS.has(key)) continue;
    const hit = selectRootCondition(nested);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * Resolves the file an `import "<name>"` of the package at `dir` would load (`exports` root
 * target, else `main` with optional `.js`, else `index.js`). Null when package.json is unreadable
 * or blocks the root export.
 */
export function packageEntry(dir: string): string | null {
  let pkg: { exports?: unknown; main?: unknown };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as unknown;
    if (!isRecord(raw)) return null;
    pkg = raw as typeof pkg;
  } catch {
    return null;
  }
  const exp = pkg.exports;
  if (exp !== undefined && exp !== null) {
    let rel: string | null | undefined;
    if (typeof exp === "string" || Array.isArray(exp)) {
      rel = selectRootCondition(exp);
    } else if (isRecord(exp)) {
      const keys = Object.keys(exp);
      if (keys.length > 0 && keys.every((k) => k.startsWith("."))) {
        rel = Object.hasOwn(exp, ".") ? selectRootCondition(exp["."]) : null;
      } else if (keys.length > 0 && keys.every((k) => !k.startsWith("."))) {
        rel = selectRootCondition(exp);
      } else {
        rel = null;
      }
    }
    if (typeof rel !== "string") return null;
    return path.resolve(dir, rel);
  }
  const rel = typeof pkg.main === "string" ? pkg.main : "./index.js";
  const file = path.resolve(dir, rel);
  if (!fs.existsSync(file) && path.extname(file) === "" && fs.existsSync(`${file}.js`)) {
    return `${file}.js`;
  }
  return file;
}

export type ConfinedEntryResult =
  { status: "none" } | { status: "ok"; path: string } | { status: "invalid"; reason: string };

interface EntryOptions {
  rootReal?: string;
  explicitEntry?: boolean;
  rejectNodeModules?: boolean;
}

function hasNestedManifest(startDir: string, stopDir: string): boolean {
  const stop = path.resolve(stopDir);
  let cursor = path.resolve(startDir);
  while (cursor !== stop) {
    if (fs.lstatSync(path.join(cursor, "package.json"), { throwIfNoEntry: false })) return true;
    const parent = path.dirname(cursor);
    if (parent === cursor) return true;
    cursor = parent;
  }
  return false;
}

/** Confines `candidate` inside `dir` (realpath containment, regular file, no shadowing package.json). */
export function resolveConfinedFile(
  candidate: string,
  dir: string,
  options: EntryOptions = {},
): ConfinedEntryResult {
  let rootReal = options.rootReal;
  if (rootReal === undefined) {
    try {
      rootReal = fs.realpathSync(dir);
    } catch (err) {
      return {
        status: "invalid",
        reason: `its package root cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (options.explicitEntry !== true) return { status: "none" };
      return { status: "invalid", reason: "its declared code entry file does not exist" };
    }
    return {
      status: "invalid",
      reason: `its code entry cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isInsideRoot(rootReal, real)) {
    return { status: "invalid", reason: "its code entry resolves outside the package root" };
  }
  if (
    options.rejectNodeModules === true &&
    path.relative(rootReal, real).split(path.sep).includes("node_modules")
  ) {
    return { status: "invalid", reason: "its code entry lies inside node_modules" };
  }
  try {
    if (!fs.statSync(real).isFile()) {
      return { status: "invalid", reason: "its code entry is not a regular file" };
    }
    if (
      hasNestedManifest(path.dirname(candidate), dir) ||
      hasNestedManifest(path.dirname(real), rootReal)
    ) {
      return {
        status: "invalid",
        reason: "its code entry lies inside a nested package.json shadowing the package root",
      };
    }
    return { status: "ok", path: real };
  } catch (err) {
    return {
      status: "invalid",
      reason: `its code entry cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function resolveConfinedPackageEntry(
  dir: string,
  options: EntryOptions = {},
): ConfinedEntryResult {
  const entry = packageEntry(dir);
  return entry === null ? { status: "none" } : resolveConfinedFile(entry, dir, options);
}
