/** Lay a carried harness store into a data root without re-encoding its artifacts. */
import { createHash } from "node:crypto";
import { constants, lstatSync, readdirSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Manifest } from "@prismshadow/penguin-hmr/manifest";

export const SERVER_APP_PLUGINS = "node_modules/@prismshadow/penguin-server/dist/app-plugins";

export interface CarriedSource {
  repo: string;
  revision: string;
  channel: "shipped-image";
  image: string;
  libraryFiles?: string;
}

export type ActiveCarriedSelection =
  | { kind: "none" }
  | { kind: "existing"; manifest: Manifest }
  | { kind: "incomplete"; manifest?: Manifest }
  | { kind: "broken"; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isSafeRelativePath(rel: string): boolean {
  if (rel === "" || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
  return rel.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function isSafeStorePointer(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("store/") && isSafeRelativePath(value);
}

/** Deterministic digest over staged regular library files (excluding node_modules and *.tmp). */
export function appPluginFilesDigest(rootDir: string): string {
  const hash = createHash("sha256");
  const walk = (absDir: string, relPrefix: string): void => {
    for (const name of readdirSync(absDir).sort()) {
      if (name === "node_modules" || name.endsWith(".tmp")) continue;
      const abs = path.join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new Error(`linked path is not allowed in staged library: ${rel}`);
      }
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        const fileDigest = createHash("sha256").update(readFileSync(abs)).digest("hex");
        hash
          .update(rel)
          .update("\0")
          .update((st.mode & 0o111) !== 0 ? "1" : "0")
          .update("\0")
          .update(fileDigest)
          .update("\0");
      } else {
        throw new Error(`unsupported file type in staged library: ${rel}`);
      }
    }
  };
  walk(rootDir, "");
  return hash.digest("hex");
}

/** Discovers loose release-installed libraries/plugins beside `lib/dist/hmr` so Home gets them directly. */
async function packagedPlugins(dir: string) {
  const exclude = new Set<string>();
  if (path.basename(dir) !== "hmr" || path.basename(path.dirname(dir)) !== "dist") {
    return { libraries: null, exclude };
  }
  const root = path.resolve(dir, "../..");
  const existingContainer = async (rel: string): Promise<string | null> => {
    try {
      const st = await fs.lstat(path.join(root, rel, "package.json"));
      return st.isFile() ? path.join(root, rel) : null;
    } catch {
      return null;
    }
  };

  const libraries =
    (await existingContainer(SERVER_APP_PLUGINS)) ?? (await existingContainer("dist/app-plugins"));
  if (libraries) {
    exclude.add("archives/app-plugins.tgz");
    exclude.add("plugins/app-plugins");
  }
  const prefix = await existingContainer("plugins");
  if (prefix) {
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(prefix, "package.json"), "utf8")) as {
        dependencies?: Record<string, unknown>;
      };
      for (const name of Object.keys(pkg.dependencies ?? {}).sort()) {
        if (!isSafeRelativePath(name) || !(await existingContainer(`plugins/node_modules/${name}`)))
          continue;
        exclude.add(`archives/plugins.${name.replace(/^@/, "").replace("/", "__")}.tgz`);
        exclude.add(`plugins/node_modules/${name}`);
      }
    } catch {
      // Ignore malformed optional plugin container here; staged validator checks it during install.
    }
  }
  return { libraries, exclude };
}

export async function readCarriedStore(dir: string): Promise<{
  text: string;
  libraries: string | null;
  exclude: Set<string>;
  manifest: Manifest;
  source: CarriedSource;
}> {
  const resolved = path.resolve(dir);
  const text = await fs.readFile(path.join(resolved, "harness.json"), "utf8");
  const parsed = JSON.parse(text) as unknown;
  if (!isObj(parsed)) throw new Error("carried store harness.json must be a JSON object");
  const manifest = parsed as Manifest;
  const { libraries, exclude } = await packagedPlugins(resolved);
  const hash = createHash("sha256").update(text);
  const libraryFiles = libraries ? appPluginFilesDigest(libraries) : undefined;
  if (libraryFiles) hash.update("\0libraries\0").update(libraryFiles);
  for (const name of exclude) hash.update("\0").update(name);
  const image = hash.digest("hex").slice(0, 16);
  return {
    text,
    libraries,
    exclude,
    manifest,
    source: {
      repo: manifest.source?.repo ?? "",
      revision: manifest.source?.revision ?? "",
      channel: "shipped-image",
      image,
      ...(libraryFiles ? { libraryFiles } : {}),
    },
  };
}

/** Inspects `<dataRoot>/hmr/harness.json` to distinguish absent, valid, repairable, or unsafe state. */
export async function inspectCarriedSelection(dataRoot: string): Promise<ActiveCarriedSelection> {
  const hmrDir = path.join(path.resolve(dataRoot), "hmr");
  const manifestPath = path.join(hmrDir, "harness.json");
  try {
    const st = await fs.lstat(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { kind: "broken", reason: "hmr/harness.json is not a regular file" };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
    return { kind: "broken", reason: String(err) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch {
    return { kind: "incomplete" };
  }
  if (!isObj(parsed)) return { kind: "incomplete" };
  if (Object.keys(parsed).length === 0) return { kind: "none" };
  const manifest = parsed as Manifest;
  const pointers = carriedStorePointers(manifest);
  if (pointers.length < 3) return { kind: "incomplete", manifest };
  for (const p of pointers) {
    if (!isSafeStorePointer(p)) return { kind: "broken", reason: `invalid pointer: ${p}` };
    try {
      await fs.access(path.join(hmrDir, ...p.split("/")));
    } catch {
      return { kind: "incomplete", manifest };
    }
  }
  const marked = manifest.source as Partial<CarriedSource> | undefined;
  if (marked?.libraryFiles && manifest.assets?.dir) {
    const appPkg = path.join(hmrDir, manifest.assets.dir, "plugins", "app-plugins", "package.json");
    try {
      await fs.access(appPkg);
    } catch {
      return { kind: "incomplete", manifest };
    }
  }
  return { kind: "existing", manifest };
}

/**
 * Copy into staging, move the immutable content into place, then atomically commit `harness.json`.
 * Existing store objects stay available to readers of the previous record.
 */
export async function layCarriedStore(
  dir: string,
  target: string,
  options?: { activation?: string; repair?: Manifest },
): Promise<CarriedSource> {
  const resolvedDir = path.resolve(dir);
  const resolvedTarget = path.resolve(target);
  const { manifest, source, libraries, exclude } = await readCarriedStore(resolvedDir);

  const content = `store/carried/${source.image}`;
  const pointer = (value: unknown, field: string): string => {
    if (!isSafeStorePointer(value)) {
      throw new Error(`invalid carried store pointer (${field}): ${String(value)}`);
    }
    return `${content}/${value.slice("store/".length)}`;
  };
  const assets = manifest.assets ?? (libraries ? { dir: "store/assets/app-plugins" } : undefined);
  const stamped: Manifest & { source: CarriedSource } = {
    ...manifest,
    ...(manifest.platform?.bundle
      ? {
          platform: {
            ...manifest.platform,
            bundle: pointer(manifest.platform.bundle, "platform.bundle"),
          },
        }
      : {}),
    ...(manifest.cli?.bundle
      ? { cli: { ...manifest.cli, bundle: pointer(manifest.cli.bundle, "cli.bundle") } }
      : {}),
    ...(manifest.web?.manifest
      ? { web: { ...manifest.web, manifest: pointer(manifest.web.manifest, "web.manifest") } }
      : {}),
    ...(assets ? { assets: { ...assets, dir: pointer(assets.dir, "assets.dir") } } : {}),
    source: { ...manifest.source, ...source },
  };
  if (options?.repair) {
    const selected = options.repair.source as CarriedSource | undefined;
    if (
      selected?.channel !== "shipped-image" ||
      selected.image !== source.image ||
      !isDeepStrictEqual(carriedStorePointers(options.repair), carriedStorePointers(stamped))
    ) {
      throw new Error("The installed image does not match the incomplete selection");
    }
  }
  if (options?.activation) {
    stamped.installActivation = { image: source.image, id: options.activation };
  } else {
    delete stamped.installActivation;
  }

  await fs.mkdir(path.dirname(resolvedTarget), { recursive: true });
  const staging = await fs.mkdtemp(
    path.join(path.dirname(resolvedTarget), `.carried-${source.image}-`),
  );
  try {
    const skip = new Set(
      [...exclude].map((name) => path.join(resolvedDir, assets?.dir ?? "", name)),
    );
    const copy = { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE };
    await fs.cp(path.join(resolvedDir, "store"), path.join(staging, "store"), {
      ...copy,
      filter: (file) => !skip.has(file),
    });
    const pointers = carriedStorePointers(manifest);
    for (const value of pointers) {
      if (!isSafeStorePointer(value)) throw new Error(`invalid carried store pointer: ${value}`);
      await fs.access(path.join(staging, "store", ...value.slice("store/".length).split("/")));
    }
    if (libraries && assets) {
      const dest = path.join(staging, assets.dir, "plugins", "app-plugins");
      await fs.cp(libraries, dest, {
        ...copy,
        filter: (file) => {
          const name = path.basename(file);
          return name !== "node_modules" && !name.endsWith(".tmp");
        },
      });
    }
    await fs.writeFile(path.join(staging, "harness.json"), JSON.stringify(stamped, null, 2), {
      flush: true,
    });
    await fs.mkdir(path.join(resolvedTarget, "store", "carried"), { recursive: true });
    const destination = path.join(resolvedTarget, ...content.split("/"));
    try {
      await fs.rename(path.join(staging, "store"), destination);
    } catch (err) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) {
        throw err;
      }
      const complete = await carriedStoreComplete(
        destination,
        pointers.map((value) => value.slice("store/".length)),
      );
      const libDigestOk =
        !source.libraryFiles ||
        !stamped.assets ||
        (() => {
          try {
            return (
              appPluginFilesDigest(
                path.join(resolvedTarget, stamped.assets.dir, "plugins", "app-plugins"),
              ) === source.libraryFiles
            );
          } catch {
            return false;
          }
        })();
      if (!complete.ok || !libDigestOk) {
        const replaced = path.join(staging, "replaced");
        await fs.rename(destination, replaced);
        try {
          await fs.rename(path.join(staging, "store"), destination);
        } catch (swapErr) {
          await fs.rename(replaced, destination).catch(() => {});
          throw swapErr;
        }
      }
    }
    if (options?.repair) return source;
    await fs.rename(path.join(staging, "harness.json"), path.join(resolvedTarget, "harness.json"));
    return source;
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/** Whether a carried store holds everything its record names. */
export async function carriedStoreComplete(
  storeDir: string,
  pointers: string[],
): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const rel of pointers) {
    if (rel.includes("\\") || rel.split("/").some((part) => part === "..")) {
      return { ok: false, reason: `invalid carried store pointer: store/${rel}` };
    }
    const at = path.join(storeDir, ...rel.split("/"));
    try {
      await fs.access(at);
    } catch {
      return { ok: false, reason: `the carried store lost ${rel}` };
    }
  }
  return { ok: true };
}

/** The pointers this manifest names, store-relative (the `store/` prefix kept). */
export function carriedStorePointers(manifest: Manifest): string[] {
  return [
    ...(manifest.platform?.bundle ? [manifest.platform.bundle] : []),
    ...(manifest.cli?.bundle ? [manifest.cli.bundle] : []),
    ...(manifest.web?.manifest ? [manifest.web.manifest] : []),
    ...(manifest.assets?.dir ? [manifest.assets.dir] : []),
  ];
}
