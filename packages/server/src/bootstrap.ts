/**
 * Minimal bootstrapper bundled into `installer.mjs` by `scripts/pack-installer.mjs`.
 * Fetches ONLY `runtime` + `host`, then hands off to Host (`server.js --onboard` or `install-release.js`).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { superviseServer } from "@prismshadow/penguin-core/runtime-env";
import { assertPhysicallyDisjoint, lstatOrNull } from "./install/download.js";
import { INSTALL_CLI_ENTRY, prepareHost, SERVER_ENTRY } from "./install/host-stage.js";

const INSTALL_DIRS = ["bin", "lib", "web", "node"] as const;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"]);

async function releaseInstallLock(installDir: string, lockKind: string): Promise<void> {
  const tmp = path.dirname(fileURLToPath(import.meta.url));
  try {
    if (
      path.dirname(tmp) === path.resolve(installDir) &&
      path.basename(tmp).startsWith(".install.")
    ) {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    if (lockKind === "flock") {
      try {
        closeSync(9);
      } catch {}
    } else if (lockKind === "dir") {
      const owner = path.join(installDir, ".installer.lock.d");
      const pid = await fsp.readFile(path.join(owner, "pid"), "utf8").catch(() => "");
      if (pid.trim() === String(process.pid)) {
        await fsp.rm(owner, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
}

async function isFreshLocalHome(installDir: string, home: string): Promise<boolean> {
  if (!LOOPBACK_HOSTS.has(process.env.HOST || "127.0.0.1")) return false;
  for (const d of INSTALL_DIRS) if (await lstatOrNull(path.join(installDir, d))) return false;
  const st = await lstatOrNull(home);
  if (!st) return true;
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  return (await fsp.readdir(home)).every((n) => n === "server.owner" || n === "server.lock");
}

function spawnServer(dir: string, extraArgs: readonly string[]): ChildProcess {
  const cli = path.join(dir, "lib/dist/penguin.js");
  return spawn(path.join(dir, "node/bin/node"), [path.join(dir, SERVER_ENTRY), ...extraArgs], {
    stdio: "inherit",
    env: {
      ...process.env,
      PENGUIN_SUPERVISED: "1",
      PENGUIN_WEB_DIST: process.env.PENGUIN_WEB_DIST || path.join(dir, "web"),
      PENGUIN_CLI_ENTRY: existsSync(cli) ? cli : "",
    },
  });
}

async function main(): Promise<void> {
  const { values: v } = parseArgs({
    options: {
      manifest: { type: "string" },
      registry: { type: "string" },
      "install-dir": { type: "string" },
      cache: { type: "string" },
      "runtime-version": { type: "string" },
      "runtime-integrity": { type: "string" },
      "lock-kind": { type: "string" },
      "bin-link": { type: "string" },
      start: { type: "boolean", default: false },
    },
  });
  const installDir = v["install-dir"] ? path.resolve(v["install-dir"]) : "";
  const home = path.resolve(process.env.PENGUIN_HOME || path.join(os.homedir(), ".penguin/data"));
  const cacheDir = v.cache ? path.resolve(v.cache) : "";
  if (!v.manifest || !v.registry || !installDir || !cacheDir) {
    throw new Error(
      "usage: installer.mjs --manifest M --registry R --install-dir D --cache C [...]",
    );
  }

  let released = false;
  const releaseOnce = async () => {
    if (released) return;
    released = true;
    await releaseInstallLock(installDir, v["lock-kind"] || "");
  };

  const stageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "stage");
  const expectedRuntime =
    v["runtime-version"] && v["runtime-integrity"]
      ? { version: v["runtime-version"], integrity: v["runtime-integrity"] }
      : undefined;

  try {
    const { root: seed, discard } = await prepareHost(v.manifest, v.registry, stageDir, cacheDir, {
      expectedRuntime,
    });
    const sharedEnv = {
      ...process.env,
      PENGUIN_HOME: home,
      PENGUIN_INSTALL_MANIFEST: v.manifest,
      PENGUIN_INSTALL_REGISTRY: v.registry,
      PENGUIN_INSTALL_DIR: installDir,
      PENGUIN_INSTALL_CACHE: cacheDir,
      PENGUIN_INSTALL_BIN_LINK: v["bin-link"] || "",
      PENGUIN_INSTALL_RUNTIME_VERSION: v["runtime-version"] || "",
      PENGUIN_INSTALL_RUNTIME_INTEGRITY: v["runtime-integrity"] || "",
    };

    // Case A: Fresh --start -> place runtime+host and boot Onboarding as first appRoot inside Server.
    if (v.start && (await isFreshLocalHome(installDir, home))) {
      for (const d of INSTALL_DIRS) await assertPhysicallyDisjoint(home, path.join(installDir, d));
      const journal = path.join(installDir, `.old.${process.pid}`);
      await fsp.mkdir(journal, { mode: 0o755 });
      await fsp.writeFile(path.join(journal, ".swap-journal"), `${INSTALL_DIRS.join("\n")}\n`, {
        flag: "wx",
      });
      try {
        for (const d of ["node", "lib", "bin"] as const) {
          if (await lstatOrNull(path.join(seed, d))) {
            await fsp.rename(path.join(seed, d), path.join(installDir, d));
          }
        }
      } catch (err) {
        for (const d of INSTALL_DIRS) {
          await fsp.rm(path.join(installDir, d), { recursive: true, force: true }).catch(() => {});
        }
        await fsp.rm(journal, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      await fsp.writeFile(path.join(journal, ".owner-pid"), `${process.pid}\n`);
      Object.assign(process.env, sharedEnv, { PENGUIN_INSTALL_JOURNAL: journal });
      await releaseOnce();
      superviseServer((restarting) => spawnServer(installDir, restarting ? [] : ["--onboard"]));
      return;
    }

    // Case B: Unattended or reinstall -> delegate staging + atomic Home commit to Host's install-release.js.
    const installCli = path.join(seed, INSTALL_CLI_ENTRY);
    if (!(await lstatOrNull(installCli))?.isFile()) {
      throw new Error(`Host package missing ${INSTALL_CLI_ENTRY}`);
    }
    const child = spawn(path.join(seed, "node/bin/node"), [installCli, seed], {
      stdio: "inherit",
      env: sharedEnv,
    });
    const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
    await discard();
    if (code !== 0) {
      throw new Error(
        signal ? `host installer killed by ${signal}` : `host installer exited (${code})`,
      );
    }
    await releaseOnce();
    if (v.start) {
      process.env.PENGUIN_HOME = home;
      superviseServer(() => spawnServer(installDir, []));
    }
  } catch (error) {
    await releaseOnce();
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("error:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
