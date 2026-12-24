/** Compose a release from immutable registry rows. No host, DI or Home is started here. */
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import {
  SERVER_APP_PLUGINS,
  appPluginFilesDigest,
  assertNoSymlinkChain,
} from "@prismshadow/penguin-library-machine/carried-store";
import {
  npmNeededBecause,
  npmInstallSteps,
  platformRefusal,
} from "@prismshadow/penguin-library-plugin/npm-requirement";
import {
  createCollisionTracker,
  extractPackage,
  extractTarballToDirectory,
  markPackageBins,
  TarballError,
  type ExtractTarballOptions,
  type PathCollisionTracker,
} from "@prismshadow/penguin-library-plugin/tarball";
import { checkEntry } from "./entry.js";
import {
  lstatOrNull,
  validateRegistryBase,
  assertPhysicallyDisjoint,
  readManifestBytes,
  ensureVerifiedBlob,
} from "./download.js";
import {
  parseManifest,
  residentStampForManifest,
  isSupportedTarget,
  type Manifest,
  type ManifestEntry,
} from "./manifest.js";

const APP_PLUGIN_DIR = `lib/${SERVER_APP_PLUGINS}`;
const PLUGINS_DIR = "lib/plugins";
const PLUGINS_NM_DIR = `${PLUGINS_DIR}/node_modules`;
const CARRIED_HMR_DIR = "lib/dist/hmr";
const PACKAGE_MANIFEST = "package-manifest.json";
const RUNTIME_REQUIRED_FILES = ["bin/node", "package.json"] as const;
export const SERVER_DIST = "lib/node_modules/@prismshadow/penguin-server/dist";
export const SERVER_ENTRY = "lib/dist/server.js";
const HOST_REQUIRED_FILES = ["lib/package.json", SERVER_DIST + "/index.js"] as const;
const LAYOUT_ROOTS: Record<"host" | "web" | "asset", readonly string[]> = {
  host: ["bin", "lib"],
  web: ["web"],
  asset: [`${PLUGINS_DIR}/offline`, CARRIED_HMR_DIR],
};
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A pin is an npm archive, not an instruction to run package scripts or resolve dependencies. */
async function placePackage(
  root: string,
  entry: ManifestEntry,
  file: string,
  paths: PathCollisionTracker,
  main: boolean,
) {
  const { role, name, version } = entry;
  const rel =
    role === "runtime"
      ? "node"
      : path.posix.join(role === "library" ? APP_PLUGIN_DIR : PLUGINS_NM_DIR, name);
  const dir = path.join(root, rel);
  if (paths.addDir(rel) || (await lstatOrNull(dir, true)))
    throw new Error(`tarball collision: ${rel}`);
  const pkg = await extractPackage(file, dir, name, version, {
    expectedTop: "package",
    symlinks: "preserve",
    requireGzip: true,
  }).catch((err) => {
    if (!(err instanceof TarballError)) throw err;
    throw new Error(`${name}@${version}: ${err.message}`, { cause: err });
  });
  const refusal = platformRefusal(pkg.manifest);
  if (refusal) throw new Error(`${name} does not install on this machine: ${refusal}`);
  // Only a prebuilt library may satisfy its dependency declarations from its bundled entry.
  const reasons =
    role === "library"
      ? npmInstallSteps(pkg.manifest, pkg.hasBindingGyp)
      : npmNeededBecause(pkg.manifest, { bindingGyp: pkg.hasBindingGyp });
  if (reasons.length) throw new Error(`${name} needs npm to install: ${reasons.join("; ")}`);
  await markPackageBins(dir, pkg.manifest, pkg.files);
  for (const inside of [...pkg.files, ...(pkg.symlinks ?? [])]) {
    if (paths.addLeaf(rel + "/" + inside)) throw new Error(`tarball collision: ${rel}/${inside}`);
  }
  if (role === "runtime") {
    requireFiles(name, "package", pkg.files, RUNTIME_REQUIRED_FILES);
    validateRuntimeMetadata(pkg.manifest);
  }
  if (role === "library" || main) return checkEntry(dir, pkg.manifest, main);
}

// Layout archives supply the app dependency list. They must never supply library files:
// each library has its own verified npm package, regardless of archive order.
function layoutMetadata(
  expectedTarget: string,
  owner: string,
): NonNullable<ExtractTarballOptions["skipEntry"]> {
  let seen = false;
  return async (relPath, kind, entry) => {
    if (
      relPath.startsWith(APP_PLUGIN_DIR + "/") &&
      relPath !== APP_PLUGIN_DIR + "/package.json" &&
      !(kind === "dir" && relPath === APP_PLUGIN_DIR + "/@prismshadow")
    ) {
      throw new TarballError(
        `tarball collision: ${owner} must not ship library files at ${relPath}`,
      );
    }
    if (relPath !== PACKAGE_MANIFEST) return false;
    if (seen)
      throw new TarballError(
        `tarball collision: duplicate penguin/${PACKAGE_MANIFEST} in ${owner}`,
      );
    seen = true;
    if (kind !== "file") {
      throw new TarballError(
        `${owner}: penguin/${PACKAGE_MANIFEST} must be a top-level regular file`,
      );
    }
    if ((entry.size ?? Infinity) > 65536)
      throw new TarballError(`${owner}: penguin/${PACKAGE_MANIFEST} too large`);
    let meta: unknown;
    try {
      meta = JSON.parse((await buffer(entry.body)).toString("utf8"));
    } catch (err) {
      throw new TarballError(`${owner}: invalid ${PACKAGE_MANIFEST}: ${errMsg(err)}`);
    }
    if (!isObj(meta) || meta.schemaVersion !== 1 || meta.target !== expectedTarget) {
      throw new TarballError(`${owner}: ${PACKAGE_MANIFEST} metadata mismatch`);
    }
    return true;
  };
}

// The extractor lists exact-case regular files from this archive, not the merged tree.
function requireFiles(owner: string, root: string, files: string[], required: readonly string[]) {
  for (const file of required) {
    if (!files.includes(file)) {
      throw new Error(`${owner} did not provide required regular file ${root}/${file}`);
    }
  }
}

async function assertStagedPath(
  targetPath: string,
  kind: "dir" | "file" | "exec",
  label: string,
): Promise<void> {
  const st = await lstatOrNull(targetPath, true);
  if (!st) throw new Error(`staged layout missing ${label}`);
  if (kind === "dir" && !st.isDirectory()) throw new Error(`${label} must be a directory`);
  if (kind !== "dir" && !st.isFile()) throw new Error(`${label} must be a regular file`);
  if (kind === "exec" && (st.mode & 0o111) === 0) throw new Error(`${label} is not executable`);
}

async function readStagedJsonObject(
  filePath: string,
  label: string,
): Promise<Record<string, unknown>> {
  await assertStagedPath(filePath, "file", label);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(filePath, "utf8"));
  } catch (err) {
    throw new Error(`${label} has invalid JSON: ${errMsg(err)}`);
  }
  if (!isObj(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed;
}

/** Ensures `penguin/lib/plugins/package.json` accurately declares every staged `role: "plugin"` package. */
async function finalizeDeployedPlugins(
  penguinRoot: string,
  manifest: Manifest,
  tracker: PathCollisionTracker,
): Promise<void> {
  const pluginEntries = manifest.nonRuntime.filter((e) => e.role === "plugin");
  if (pluginEntries.length === 0) return;
  const manifestRel = `${PLUGINS_DIR}/package.json`;
  const manifestAbs = path.join(penguinRoot, ...manifestRel.split("/"));
  if (!tracker.hasLeaf(manifestRel)) {
    pluginEntries.sort((a, b) => cmp(a.name, b.name));
    const dependencies = Object.fromEntries(pluginEntries.map((e) => [e.name, e.version]));
    if (tracker.addLeaf(manifestRel) !== null) {
      throw new Error(`tarball collision: penguin/${manifestRel} already exists`);
    }
    await fsp.mkdir(path.dirname(manifestAbs), { recursive: true, mode: 0o755 });
    await fsp.writeFile(
      manifestAbs,
      `${JSON.stringify(
        { name: "penguin-builtin-plugins", private: true, version: "0.0.0", dependencies },
        null,
        2,
      )}\n`,
      { mode: 0o644, flag: "wx" },
    );
    return;
  }
  const pkg = await readStagedJsonObject(manifestAbs, `penguin/${manifestRel}`);
  if (!isObj(pkg.dependencies))
    throw new Error(`penguin/${manifestRel} must declare a dependencies object`);
  for (const { name, version } of pluginEntries) {
    if (pkg.dependencies[name] !== version) {
      throw new Error(
        `penguin/${manifestRel} version mismatch for ${name}: expected ${version}, got ${JSON.stringify(pkg.dependencies[name])}`,
      );
    }
  }
}

async function pinDeployedLibraries(penguinRoot: string, manifest: Manifest): Promise<void> {
  const dir = path.join(penguinRoot, APP_PLUGIN_DIR);
  const libraries = manifest.nonRuntime.filter((e) => e.role === "library");
  if (libraries.length === 0) {
    if (await lstatOrNull(dir, true)) {
      throw new Error(
        `staged layout contains penguin/${APP_PLUGIN_DIR} without matching role=library manifest rows`,
      );
    }
    return;
  }
  const file = path.join(dir, "package.json");
  const pkg = await readStagedJsonObject(file, file);
  const declared = pkg.dependencies;
  if (!isObj(declared) || Object.keys(declared).length !== libraries.length) {
    throw new Error("app-plugins dependencies do not match the release libraries");
  }
  // The updater compares each published pin and the installed files before reusing a library.
  const dependencies: Record<string, string> = {};
  const penguinLibraryIntegrity: Record<string, { integrity: string; filesSha256: string }> = {};
  for (const { name, version, integrity } of libraries.sort((a, b) => cmp(a.name, b.name))) {
    if (typeof declared[name] !== "string" || !declared[name]) {
      throw new Error("missing app-plugins dependency: " + name);
    }
    dependencies[name] = version;
    penguinLibraryIntegrity[name] = {
      integrity,
      filesSha256: appPluginFilesDigest(path.join(dir, name)),
    };
  }
  const container = { ...pkg, dependencies, penguinLibraryIntegrity };
  await fsp.writeFile(file, JSON.stringify(container, null, 2) + "\n");
}

function validateRuntimeMetadata(pkg: Record<string, unknown>) {
  const expectedOs = process.platform,
    expectedArch = process.arch;
  const single = (v: unknown, want: string) => Array.isArray(v) && v.length === 1 && v[0] === want;
  const meta = isObj(pkg.penguin) ? pkg.penguin : null;
  if (
    !meta ||
    meta.kind !== "runtime" ||
    meta.runtime !== "node" ||
    (meta.executable !== undefined &&
      meta.executable !== "bin/node" &&
      meta.executable !== "./bin/node") ||
    !single(pkg.os, expectedOs) ||
    (pkg.cpu !== undefined && !single(pkg.cpu, expectedArch)) ||
    (meta.os !== undefined && !single(meta.os, expectedOs)) ||
    !single(meta.arch, expectedArch)
  ) {
    throw new Error("runtime package.json metadata mismatch");
  }
}

async function selectMain(penguinRoot: string, manifest: Manifest, bytes: Buffer) {
  const hmrSegs = CARRIED_HMR_DIR.split("/");
  const harnessCheck = await assertNoSymlinkChain(
    penguinRoot,
    [...hmrSegs, "harness.json"],
    "file",
    { requireExist: true },
  );
  if (!harnessCheck.ok) {
    throw new Error(
      `cannot select non-host main ${manifest.main}: staged host does not carry valid ${CARRIED_HMR_DIR}/harness.json (${harnessCheck.reason})`,
    );
  }
  const hmrDir = path.join(penguinRoot, ...hmrSegs);
  const storeCheck = await assertNoSymlinkChain(hmrDir, ["store"], "dir", { requireExist: true });
  if (!storeCheck.ok) throw new Error(`staged carried store invalid: ${storeCheck.reason}`);
  const harnessPath = path.join(hmrDir, "harness.json");
  const harness = await readStagedJsonObject(
    harnessPath,
    `penguin/${CARRIED_HMR_DIR}/harness.json`,
  );
  const sha = createHash("sha1").update(bytes).digest("hex").slice(0, 16);
  const platformDirCheck = await assertNoSymlinkChain(hmrDir, ["store", "platform"], "dir");
  if (!platformDirCheck.ok)
    throw new Error(`staged carried store invalid: ${platformDirCheck.reason}`);
  const platformDir = path.join(hmrDir, "store", "platform");
  await fsp.rm(platformDir, { recursive: true, force: true });
  await fsp.mkdir(platformDir, { recursive: true, mode: 0o755 });
  await fsp.writeFile(path.join(platformDir, `${sha}.mjs`), bytes, { mode: 0o644 });
  const nextHarness = {
    ...harness,
    platform: {
      ...(isObj(harness.platform) ? harness.platform : {}),
      bundle: `store/platform/${sha}.mjs`,
    },
  };
  await fsp.writeFile(harnessPath, `${JSON.stringify(nextHarness, null, 2)}\n`, { mode: 0o644 });
}

/** Verify the two packages needed to bind a Server. Keep one collision tracker for the entire release. */
export async function prepareHost(
  spec: string,
  registryBase: string,
  stageDir: string,
  cacheDir: string,
  options?: { expectedRuntime?: Pick<ManifestEntry, "version" | "integrity"> },
) {
  if (!spec || !registryBase || !stageDir || !cacheDir)
    throw new Error("MANIFEST_FILE, REGISTRY_BASE, STAGE_DIR, and CACHE_DIR are required");
  const target = `${process.platform}-${process.arch}`;
  if (!isSupportedTarget(target) || process.platform === "win32")
    throw new Error("unsupported local staging platform: " + target);
  const registry = validateRegistryBase(registryBase);
  const stage = path.resolve(stageDir);
  const cache = path.resolve(cacheDir);
  await assertPhysicallyDisjoint(stage, cache);
  const existing = await lstatOrNull(stage);
  if (existing && (!existing.isDirectory() || (await fsp.readdir(stage)).length))
    throw new Error("STAGE_DIR must be an empty directory: " + stage);
  const release = parseManifest(await readManifestBytes(spec), { expectedTarget: target });
  const pin = options?.expectedRuntime;
  if (
    pin &&
    (pin.integrity !== release.runtime.integrity || pin.version !== release.runtime.version)
  ) {
    throw new Error("manifest runtime does not match bootstrap runtime pin");
  }
  await fsp.mkdir(cache, { recursive: true });
  await assertPhysicallyDisjoint(stage, cache);
  const root = path.join(stage, "penguin");
  if (!existing) {
    await fsp.mkdir(path.dirname(stage), { recursive: true });
    await fsp.mkdir(stage, { mode: 0o755 });
  }
  const discard = async () => {
    await fsp.rm(root, { recursive: true, force: true });
    if (!existing) await fsp.rmdir(stage).catch(() => {});
  };
  await fsp.mkdir(root, { mode: 0o755 });
  try {
    const paths = createCollisionTracker(true);
    const regularOnly = new Set<string>(HOST_REQUIRED_FILES);
    const download = (item: ManifestEntry, signal?: AbortSignal) =>
      ensureVerifiedBlob(item, registry, cache, signal);
    async function unpack(item: ManifestEntry, root: string, file: string) {
      const { role, name, version } = item;
      if (role === "runtime" || role === "library" || role === "plugin") {
        return placePackage(root, item, file, paths, name === release.main);
      } else {
        const layout = await extractTarballToDirectory(file, root, {
          expectedTop: "penguin",
          symlinks: "preserve",
          allowedRoots: LAYOUT_ROOTS[role],
          requireGzip: true,
          collisions: paths,
          regularOnly,
          skipEntry: layoutMetadata(target, `${name}@${version}`),
        });
        if (role === "host") {
          requireFiles(name, "penguin", layout.files, HOST_REQUIRED_FILES);
          const pkg = await readStagedJsonObject(
            path.join(root, "lib/package.json"),
            "lib/package.json",
          );
          if (pkg.version !== version)
            throw new Error("staged host version mismatch: expected " + version);
        }
      }
    }
    await unpack(release.runtime, root, await download(release.runtime));
    await assertStagedPath(path.join(root, "node/bin/node"), "exec", "node/bin/node");
    await unpack(release.host, root, await download(release.host));
    // The running program is the anchor for installed plugins, native assets and the
    // carried image. Give the real Server entry that location, just like the CLI.
    if (paths.addLeaf(SERVER_ENTRY)) throw new Error("tarball collision: " + SERVER_ENTRY);
    await fsp.mkdir(path.join(root, "lib/dist"), { recursive: true });
    await fsp.symlink(
      path.posix.relative("lib/dist", SERVER_DIST + "/index.js"),
      path.join(root, SERVER_ENTRY),
    );
    const remaining = release.nonRuntime.filter((p) => p !== release.host);
    async function complete(
      root: string,
      get: (item: ManifestEntry, done: number) => Promise<string> = (item) => download(item),
    ) {
      let main: Buffer | undefined;
      for (const [i, item] of remaining.entries()) {
        const entry = await unpack(item, root, await get(item, i + 2));
        if (entry) main = entry;
      }
      for (const dir of ["lib", "node", "web"])
        await assertStagedPath(path.join(root, dir), "dir", dir);
      await finalizeDeployedPlugins(root, release, paths);
      await pinDeployedLibraries(root, release);
      if (release.main !== release.host.name) {
        if (!main) throw new Error("missing manifest main " + release.main);
        await selectMain(root, release, main);
      }
      await fsp.writeFile(
        path.join(root, "lib", ".install-identity.json"),
        JSON.stringify(residentStampForManifest(release)) + "\n",
        { mode: 0o644, flag: "wx" },
      );
    }
    return { release, root, download, complete, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}

/** An unattended install stages everything before the usual stopped-Home swap. */
export async function stageRelease(...args: Parameters<typeof prepareHost>) {
  const { release, root, complete, discard } = await prepareHost(...args);
  try {
    await complete(root);
    return {
      version: release.version,
      target: release.target,
      main: release.main,
      hostVersion: release.host.version,
      penguinDir: root,
    };
  } catch (error) {
    await discard();
    throw error;
  }
}
