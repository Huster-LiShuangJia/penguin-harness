/**
 * Minimal runtime + host staging primitive shared by `bootstrap.ts` (installer.mjs) and `stage.ts`.
 * Deliberately free of `es-module-lexer`, `carried-store`, `lock.ts`, and `onboarding`.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import {
  npmInstallSteps,
  npmNeededBecause,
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
import {
  assertPhysicallyDisjoint,
  ensureVerifiedBlob,
  lstatOrNull,
  readManifestBytes,
  validateRegistryBase,
} from "./download.js";
import { isSupportedTarget, parseManifest, type Manifest, type ManifestEntry } from "./manifest.js";

export const APP_PLUGIN_DIR = "lib/node_modules/@prismshadow/penguin-server/dist/app-plugins";
export const SERVER_DIST = "lib/node_modules/@prismshadow/penguin-server/dist";
export const SERVER_ENTRY = "lib/dist/server.js";
export const INSTALL_CLI_ENTRY = `${SERVER_DIST}/install-release.js`;
const PACKAGE_MANIFEST = "package-manifest.json";
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function layoutMetadata(
  expectedTarget: string,
  owner: string,
): NonNullable<ExtractTarballOptions["skipEntry"]> {
  let seen = false;
  return async (relPath, kind, entry) => {
    if (
      relPath.startsWith(`${APP_PLUGIN_DIR}/`) &&
      relPath !== `${APP_PLUGIN_DIR}/package.json` &&
      !(kind === "dir" && relPath === `${APP_PLUGIN_DIR}/@prismshadow`)
    ) {
      throw new TarballError(
        `tarball collision: ${owner} must not ship library files at ${relPath}`,
      );
    }
    if (relPath !== PACKAGE_MANIFEST) return false;
    if (seen) throw new TarballError(`tarball collision: duplicate penguin/${PACKAGE_MANIFEST}`);
    seen = true;
    if (kind !== "file" || (entry.size ?? Infinity) > 65536) {
      throw new TarballError(`${owner}: invalid penguin/${PACKAGE_MANIFEST}`);
    }
    const meta = JSON.parse((await buffer(entry.body)).toString("utf8")) as unknown;
    if (!isObj(meta) || meta.schemaVersion !== 1 || meta.target !== expectedTarget) {
      throw new TarballError(`${owner}: ${PACKAGE_MANIFEST} metadata mismatch`);
    }
    return true;
  };
}

export async function assertStagedPath(
  targetPath: string,
  kind: "dir" | "file" | "exec",
  label: string,
): Promise<void> {
  const st = await lstatOrNull(targetPath, true);
  if (!st) throw new Error(`staged layout missing ${label}`);
  if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
    throw new Error(`${label} must be a ${kind === "dir" ? "directory" : "regular file"}`);
  }
  if (kind === "exec" && (st.mode & 0o111) === 0) throw new Error(`${label} is not executable`);
}

export async function readStagedJsonObject(
  filePath: string,
  label: string,
): Promise<Record<string, unknown>> {
  await assertStagedPath(filePath, "file", label);
  const parsed = JSON.parse(await fsp.readFile(filePath, "utf8")) as unknown;
  if (!isObj(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed;
}

/** Shared npm-package unpack + platform/install-script check + bin chmod for runtime/library/plugin. */
export async function unpackNpmPackage(
  root: string,
  rel: string,
  entry: ManifestEntry,
  file: string,
  paths: PathCollisionTracker,
) {
  const dir = path.join(root, rel);
  if (paths.addDir(rel) || (await lstatOrNull(dir, true))) {
    throw new Error(`tarball collision: ${rel}`);
  }
  const pkg = await extractPackage(file, dir, entry.name, entry.version, {
    expectedTop: "package",
    symlinks: "preserve",
    requireGzip: true,
  }).catch((err) => {
    if (err instanceof TarballError) {
      throw new Error(`${entry.name}@${entry.version}: ${err.message}`, { cause: err });
    }
    throw err;
  });
  const refusal = platformRefusal(pkg.manifest);
  if (refusal) throw new Error(`${entry.name} does not install on this machine: ${refusal}`);
  const reasons =
    entry.role === "library"
      ? npmInstallSteps(pkg.manifest, pkg.hasBindingGyp)
      : npmNeededBecause(pkg.manifest, { bindingGyp: pkg.hasBindingGyp });
  if (reasons.length) throw new Error(`${entry.name} needs npm to install: ${reasons.join("; ")}`);
  await markPackageBins(dir, pkg.manifest, pkg.files);
  for (const inside of [...pkg.files, ...(pkg.symlinks ?? [])]) {
    if (paths.addLeaf(`${rel}/${inside}`)) throw new Error(`tarball collision: ${rel}/${inside}`);
  }
  return { dir, pkg };
}

function validateRuntimeMetadata(pkg: Record<string, unknown>) {
  const single = (v: unknown, want: string) => Array.isArray(v) && v.length === 1 && v[0] === want;
  const meta = isObj(pkg.penguin) ? pkg.penguin : null;
  if (
    !meta ||
    meta.kind !== "runtime" ||
    meta.runtime !== "node" ||
    (meta.executable !== undefined &&
      meta.executable !== "bin/node" &&
      meta.executable !== "./bin/node") ||
    !single(pkg.os, process.platform) ||
    (pkg.cpu !== undefined && !single(pkg.cpu, process.arch)) ||
    (meta.os !== undefined && !single(meta.os, process.platform)) ||
    !single(meta.arch, process.arch)
  ) {
    throw new Error("runtime package.json metadata mismatch");
  }
}

/** Stages ONLY `runtime` (`node/`) + `host` (`lib/`, `bin/`) + `lib/dist/server.js` into `stageDir/penguin`. */
export async function prepareHost(
  spec: string,
  registryBase: string,
  stageDir: string,
  cacheDir: string,
  options?: { expectedRuntime?: Pick<ManifestEntry, "version" | "integrity"> },
): Promise<{
  release: Manifest;
  registry: string;
  cache: string;
  root: string;
  paths: PathCollisionTracker;
  discard: () => Promise<void>;
}> {
  const target = `${process.platform}-${process.arch}`;
  if (!isSupportedTarget(target) || process.platform === "win32") {
    throw new Error(`unsupported local staging platform: ${target}`);
  }
  const registry = validateRegistryBase(registryBase);
  const stage = path.resolve(stageDir);
  const cache = path.resolve(cacheDir);
  await assertPhysicallyDisjoint(stage, cache);
  const existing = await lstatOrNull(stage);
  if (existing && (!existing.isDirectory() || (await fsp.readdir(stage)).length)) {
    throw new Error(`STAGE_DIR must be an empty directory: ${stage}`);
  }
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
  if (!existing) await fsp.mkdir(stage, { recursive: true, mode: 0o755 });
  const discard = async () => {
    await fsp.rm(root, { recursive: true, force: true });
    if (!existing) await fsp.rmdir(stage).catch(() => {});
  };
  await fsp.mkdir(root, { mode: 0o755 });
  try {
    const paths = createCollisionTracker(true);
    const runtimeFile = await ensureVerifiedBlob(release.runtime, registry, cache);
    const { pkg: rtPkg } = await unpackNpmPackage(
      root,
      "node",
      release.runtime,
      runtimeFile,
      paths,
    );
    if (!rtPkg.files.includes("bin/node")) throw new Error("runtime package missing bin/node");
    validateRuntimeMetadata(rtPkg.manifest);
    await assertStagedPath(path.join(root, "node/bin/node"), "exec", "node/bin/node");

    const hostFile = await ensureVerifiedBlob(release.host, registry, cache);
    const hostLayout = await extractTarballToDirectory(hostFile, root, {
      expectedTop: "penguin",
      symlinks: "preserve",
      allowedRoots: ["bin", "lib"],
      requireGzip: true,
      collisions: paths,
      skipEntry: layoutMetadata(target, `${release.host.name}@${release.host.version}`),
    });
    for (const req of ["lib/package.json", `${SERVER_DIST}/index.js`]) {
      if (!hostLayout.files.includes(req)) throw new Error(`${release.host.name} missing ${req}`);
    }
    const hostPkg = await readStagedJsonObject(
      path.join(root, "lib/package.json"),
      "lib/package.json",
    );
    if (hostPkg.version !== release.host.version) {
      throw new Error(`staged host version mismatch: expected ${release.host.version}`);
    }
    if (paths.addLeaf(SERVER_ENTRY)) throw new Error(`tarball collision: ${SERVER_ENTRY}`);
    await fsp.mkdir(path.join(root, "lib/dist"), { recursive: true });
    await fsp.symlink(
      path.posix.relative("lib/dist", `${SERVER_DIST}/index.js`),
      path.join(root, SERVER_ENTRY),
    );
    return { release, registry, cache, root, paths, discard };
  } catch (error) {
    await discard();
    throw error;
  }
}
