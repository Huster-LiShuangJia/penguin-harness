/** Host-owned release staging engine shared by `install-release.js` and Onboarding `appRoot`. */
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { appPluginFilesDigest } from "@prismshadow/penguin-library-machine/carried-store";
import {
  createCollisionTracker,
  extractTarballToDirectory,
  type PathCollisionTracker,
} from "@prismshadow/penguin-library-plugin/tarball";
import { ensureVerifiedBlob, lstatOrNull } from "./download.js";
import { checkEntry } from "./entry.js";
import {
  APP_PLUGIN_DIR,
  assertStagedPath,
  layoutMetadata,
  prepareHost,
  readStagedJsonObject,
  SERVER_DIST,
  SERVER_ENTRY,
  unpackNpmPackage,
} from "./host-stage.js";
import { residentStampForManifest, type Manifest, type ManifestEntry } from "./manifest.js";

export { prepareHost, SERVER_DIST, SERVER_ENTRY };

const PLUGINS_DIR = "lib/plugins";
const CARRIED_HMR_DIR = "lib/dist/hmr";
const LAYOUT_ROOTS: Record<"web" | "asset", readonly string[]> = {
  web: ["web"],
  asset: [`${PLUGINS_DIR}/offline`, CARRIED_HMR_DIR],
};
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

async function finalizeDeployedPlugins(
  penguinRoot: string,
  manifest: Manifest,
  tracker: PathCollisionTracker,
): Promise<void> {
  const plugins = manifest.nonRuntime
    .filter((e) => e.role === "plugin")
    .sort((a, b) => cmp(a.name, b.name));
  if (plugins.length === 0) return;
  const rel = `${PLUGINS_DIR}/package.json`;
  const abs = path.join(penguinRoot, ...rel.split("/"));
  if (!tracker.hasLeaf(rel) && !(await lstatOrNull(abs, true))) {
    const dependencies = Object.fromEntries(plugins.map((e) => [e.name, e.version]));
    await fsp.mkdir(path.dirname(abs), { recursive: true, mode: 0o755 });
    await fsp.writeFile(
      abs,
      `${JSON.stringify({ name: "penguin-builtin-plugins", private: true, version: "0.0.0", dependencies }, null, 2)}\n`,
      { mode: 0o644, flag: "wx" },
    );
    return;
  }
  const pkg = await readStagedJsonObject(abs, `penguin/${rel}`);
  if (!isObj(pkg.dependencies)) throw new Error(`penguin/${rel} must declare dependencies`);
  for (const { name, version } of plugins) {
    if (pkg.dependencies[name] !== version) {
      throw new Error(`penguin/${rel} version mismatch for ${name}: expected ${version}`);
    }
  }
}

async function pinDeployedLibraries(penguinRoot: string, manifest: Manifest): Promise<void> {
  const dir = path.join(penguinRoot, APP_PLUGIN_DIR);
  const libraries = manifest.nonRuntime
    .filter((e) => e.role === "library")
    .sort((a, b) => cmp(a.name, b.name));
  if (libraries.length === 0) {
    if (await lstatOrNull(dir, true)) {
      throw new Error(`staged layout contains ${APP_PLUGIN_DIR} without role=library rows`);
    }
    return;
  }
  const file = path.join(dir, "package.json");
  const pkg = await readStagedJsonObject(file, file);
  const declared = pkg.dependencies;
  if (!isObj(declared) || Object.keys(declared).length !== libraries.length) {
    throw new Error("app-plugins dependencies do not match the release libraries");
  }
  const dependencies: Record<string, string> = {};
  const penguinLibraryIntegrity: Record<string, { integrity: string; filesSha256: string }> = {};
  for (const { name, version, integrity } of libraries) {
    if (typeof declared[name] !== "string" || !declared[name]) {
      throw new Error(`missing app-plugins dependency: ${name}`);
    }
    dependencies[name] = version;
    penguinLibraryIntegrity[name] = {
      integrity,
      filesSha256: appPluginFilesDigest(path.join(dir, name)),
    };
  }
  await fsp.writeFile(
    file,
    `${JSON.stringify({ ...pkg, dependencies, penguinLibraryIntegrity }, null, 2)}\n`,
  );
}

async function selectMain(penguinRoot: string, bytes: Buffer): Promise<void> {
  const hmrDir = path.join(penguinRoot, ...CARRIED_HMR_DIR.split("/"));
  const harnessPath = path.join(hmrDir, "harness.json");
  const harness = await readStagedJsonObject(
    harnessPath,
    `penguin/${CARRIED_HMR_DIR}/harness.json`,
  );
  await assertStagedPath(path.join(hmrDir, "store"), "dir", `penguin/${CARRIED_HMR_DIR}/store`);
  const sha = createHash("sha1").update(bytes).digest("hex").slice(0, 16);
  const platformDir = path.join(hmrDir, "store", "platform");
  await fsp.rm(platformDir, { recursive: true, force: true });
  await fsp.mkdir(platformDir, { recursive: true, mode: 0o755 });
  await fsp.writeFile(path.join(platformDir, `${sha}.mjs`), bytes, { mode: 0o644 });
  const next = {
    ...harness,
    platform: {
      ...(isObj(harness.platform) ? harness.platform : {}),
      bundle: `store/platform/${sha}.mjs`,
    },
  };
  await fsp.writeFile(harnessPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 });
}

export interface CompleteReleaseOptions {
  paths?: PathCollisionTracker;
  fetchItem?: (item: ManifestEntry, fetchedSoFar: number, total: number) => Promise<string>;
}

/** Stages all non-host packages (`web`, `library`, `plugin`, `asset`) on top of an existing `runtime` + `host`. */
export async function completeRelease(
  root: string,
  release: Manifest,
  registry: string,
  cacheDir: string,
  options?: CompleteReleaseOptions,
): Promise<void> {
  const paths = options?.paths ?? createCollisionTracker(true);
  const remaining = release.nonRuntime.filter((p) => p !== release.host);
  const total = release.nonRuntime.length + 1;
  const fetchItem =
    options?.fetchItem ?? ((item: ManifestEntry) => ensureVerifiedBlob(item, registry, cacheDir));

  let mainBytes: Buffer | undefined;
  for (const [i, item] of remaining.entries()) {
    const file = await fetchItem(item, i + 2, total);
    if (item.role === "library" || item.role === "plugin") {
      const rel = path.posix.join(
        item.role === "library" ? APP_PLUGIN_DIR : `${PLUGINS_DIR}/node_modules`,
        item.name,
      );
      const { dir, pkg } = await unpackNpmPackage(root, rel, item, file, paths);
      const isMain = item.name === release.main;
      if (item.role === "library" || isMain) {
        const entry = await checkEntry(dir, pkg.manifest, isMain);
        if (entry) mainBytes = entry;
      }
    } else if (item.role === "web" || item.role === "asset") {
      await extractTarballToDirectory(file, root, {
        expectedTop: "penguin",
        symlinks: "preserve",
        allowedRoots: LAYOUT_ROOTS[item.role],
        requireGzip: true,
        collisions: paths,
        skipEntry: layoutMetadata(release.target, `${item.name}@${item.version}`),
      });
    }
  }
  for (const dir of ["lib", "node", "web"])
    await assertStagedPath(path.join(root, dir), "dir", dir);
  await finalizeDeployedPlugins(root, release, paths);
  await pinDeployedLibraries(root, release);
  if (release.main !== release.host.name) {
    if (!mainBytes) throw new Error(`missing manifest main ${release.main}`);
    await selectMain(root, mainBytes);
  }
  await fsp.writeFile(
    path.join(root, "lib", ".install-identity.json"),
    `${JSON.stringify(residentStampForManifest(release))}\n`,
    { mode: 0o644, flag: "wx" },
  );
}

/** Full in-process staging helper (runtime + host + remaining packages). */
export async function stageRelease(...args: Parameters<typeof prepareHost>) {
  const { release, registry, cache, root, paths, discard } = await prepareHost(...args);
  try {
    await completeRelease(root, release, registry, cache, { paths });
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
