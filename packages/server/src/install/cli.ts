/** Host-owned unattended/reinstall entrypoint (`dist/install-release.js`) invoked by `installer.mjs`. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commitReleaseInstall } from "./commit.js";
import { readManifestBytes, validateRegistryBase } from "./download.js";
import { parseManifest } from "./manifest.js";
import { completeRelease } from "./stage.js";

export async function runInstallReleaseCli(stageRoot: string, env = process.env): Promise<void> {
  const spec = env.PENGUIN_INSTALL_MANIFEST;
  const registryRaw = env.PENGUIN_INSTALL_REGISTRY;
  const installDir = env.PENGUIN_INSTALL_DIR;
  const home = env.PENGUIN_HOME;
  const cacheDir = env.PENGUIN_INSTALL_CACHE;
  if (!stageRoot || !spec || !registryRaw || !installDir || !home || !cacheDir) {
    throw new Error("missing install-release environment or stage directory");
  }
  const target = `${process.platform}-${process.arch}`;
  const registry = validateRegistryBase(registryRaw);
  const release = parseManifest(await readManifestBytes(spec), { expectedTarget: target });
  const rtVer = env.PENGUIN_INSTALL_RUNTIME_VERSION;
  const rtInt = env.PENGUIN_INSTALL_RUNTIME_INTEGRITY;
  if (
    rtVer &&
    rtInt &&
    (release.runtime.version !== rtVer || release.runtime.integrity !== rtInt)
  ) {
    throw new Error("manifest runtime does not match bootstrap runtime pin");
  }
  await completeRelease(stageRoot, release, registry, path.resolve(cacheDir));
  await commitReleaseInstall({
    stageRoot,
    installDir,
    home,
    binLink: env.PENGUIN_INSTALL_BIN_LINK || undefined,
  });
  console.log(`PenguinHarness ${release.version} installed to ${path.resolve(installDir)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runInstallReleaseCli(process.argv[2] || "").catch((error) => {
    console.error("error:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
