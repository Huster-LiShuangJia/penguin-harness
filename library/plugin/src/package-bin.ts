import { posix } from "node:path";

/** `path.join('.', path.join('/', p))` over `\` and `:` unified, '' when it names the root (npm's secureAndUnixifyPath). */
function securePath(ref: string): string {
  const unix = ref.replace(/\\|:/g, "/");
  const secured = posix.join(".", posix.join("/", unix)).replace(/\\|:/g, "/");
  return secured.startsWith("./") ? "" : secured;
}

/** The manifest's `bin` as npm normalizes it (@npmcli/package-json's `bin` and `binDir` steps). */
export function normalizedBins(
  manifest: Record<string, unknown>,
  tree?: { files: Iterable<string> },
): Record<string, string> {
  let bin = manifest.bin as unknown;
  const directories = manifest.directories as { bin?: unknown } | undefined;
  if (
    (bin === undefined || bin === null || bin === "") &&
    typeof directories?.bin === "string" &&
    tree !== undefined
  ) {
    const binPath = securePath(directories.bin);
    const out: Record<string, string> = {};
    for (const file of tree.files) {
      if (binPath === "" || !file.startsWith(`${binPath}/`)) continue;
      const inside = file.slice(binPath.length + 1);
      // glob's `**` passes over dot files and dot folders.
      if (inside === "" || inside.split("/").some((part) => part.startsWith("."))) continue;
      out[posix.basename(inside)] = `${binPath}/${securePath(inside)}`;
    }
    return out;
  }
  if (typeof bin === "string") {
    if (typeof manifest.name !== "string") return {};
    bin = { [manifest.name]: bin };
  } else if (Array.isArray(bin)) {
    bin = Object.fromEntries(
      bin.filter((k): k is string => typeof k === "string").map((k) => [posix.basename(k), k]),
    );
  }
  if (typeof bin !== "object" || bin === null) return {};
  const out: Record<string, string> = {};
  for (const [key, target] of Object.entries(bin as Record<string, unknown>)) {
    if (typeof target !== "string") continue;
    const base = posix.basename(securePath(key));
    const binTarget = securePath(target);
    if (base === "" || binTarget === "") continue;
    out[base] = binTarget;
  }
  return out;
}
