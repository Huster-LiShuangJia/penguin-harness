/** Check a pinned prebuilt entry without executing it. Only the selected main is copied out. */
import fs from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { init, parse } from "es-module-lexer";
import {
  resolveConfinedFile,
  resolveConfinedPackageEntry,
} from "@prismshadow/penguin-core/package-entry";

export async function checkEntry(dir: string, pkg: Record<string, unknown>, main: boolean) {
  const rootReal = await fs.realpath(dir);
  const options = { rootReal, explicitEntry: true, rejectNodeModules: true };
  const root = resolveConfinedPackageEntry(dir, options);
  if (root.status !== "ok")
    throw new Error(root.status === "none" ? "invalid root entry" : root.reason);
  const files = new Set([root.path]);
  await init;
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (ext === ".json" && file !== root.path) continue;
    if (ext !== ".mjs" && !(ext === ".js" && pkg.type === "module")) {
      throw new Error(`${file} must be an ES module`);
    }
    const bytes = await fs.readFile(file);
    const [imports, exports] = parse(bytes.toString("utf8"), file);
    if (main && !exports.some((e) => e.n === "hotPlatform")) {
      throw new Error(`manifest main ${pkg.name} does not export 'hotPlatform'`);
    }
    for (const { d, n: spec } of imports) {
      if (d !== -1) continue;
      if (!spec) throw new Error(`unparseable static import in ${file}`);
      if (isBuiltin(spec)) continue;
      if (main) throw new Error(`manifest main ${pkg.name} has non-builtin static import ${spec}`);
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        throw new Error(`unresolved external dependency ${JSON.stringify(spec)} in ${file}`);
      }
      if (/[\0\\?#]/.test(spec)) throw new Error(`invalid local import ${spec} in ${file}`);
      const local = fileURLToPath(new URL(spec, pathToFileURL(file)));
      if (files.has(local)) continue;
      const result = resolveConfinedFile(local, rootReal, options);
      if (result.status !== "ok")
        throw new Error(`missing or uncontained local import ${spec} in ${file}`);
      files.add(result.path);
    }
    if (main) return bytes;
  }
}
