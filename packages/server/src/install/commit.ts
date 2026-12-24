/**
 * Single atomic install-dir swap & Home activation transaction in TypeScript.
 * Holds `<home>/server.owner` across the entire directory swap and `layCarriedStore` commit,
 * eliminating POSIX shell Home-transaction scripts and lock-gap races.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { layCarriedStore } from "@prismshadow/penguin-library-machine/carried-store";
import { acquireRootOwner } from "../lock.js";
import { assertPhysicallyDisjoint, lstatOrNull } from "./download.js";

const INSTALL_DIRS = ["bin", "lib", "web", "node"] as const;

/** True when `home` is absent or an empty non-symlink directory (optionally ignoring active lock files). */
export async function isPristineEmptyHome(home: string, allowOwnLock = false): Promise<boolean> {
  const st = await lstatOrNull(home);
  if (!st) return true;
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  const entries = await fsp.readdir(home);
  return entries.every(
    (name) => allowOwnLock && (name === "server.owner" || name === "server.lock"),
  );
}

/** Atomically links `<binLink>` -> `<installDir>/bin/penguin` when the CLI wrapper exists. */
export async function updateBinLink(installDir: string, binLink?: string): Promise<void> {
  if (!binLink) return;
  const target = path.join(installDir, "bin", "penguin");
  if (!existsSync(target)) return;
  try {
    await fsp.mkdir(path.dirname(binLink), { recursive: true });
    const tmp = `${binLink}.new-${randomUUID()}`;
    await fsp.symlink(target, tmp);
    await fsp.rename(tmp, binLink);
  } catch (error) {
    console.warn(`Installed, but could not update ${binLink}: ${String(error)}`);
  }
}

export interface CommitReleaseOptions {
  stageRoot: string;
  installDir: string;
  home: string;
  binLink?: string;
}

/**
 * Atomically replaces `<installDir>/{bin,lib,web,node}` from `<stageRoot>` and activates
 * `<installDir>/lib/dist/hmr` into `<home>/hmr` under one `<home>/server.owner` lock.
 */
export async function commitReleaseInstall({
  stageRoot,
  installDir,
  home,
  binLink,
}: CommitReleaseOptions): Promise<void> {
  const dest = path.resolve(installDir);
  const stage = path.resolve(stageRoot);
  const homeDir = path.resolve(home);

  for (const d of INSTALL_DIRS) {
    await assertPhysicallyDisjoint(homeDir, path.join(dest, d));
  }

  const stageCarried = path.join(stage, "lib", "dist", "hmr");
  const hasCarried = Boolean(await lstatOrNull(stageCarried));
  if (!hasCarried) {
    if (await lstatOrNull(path.join(dest, "lib", "dist", "hmr"))) {
      throw new Error(
        "cannot replace an installation with a carried image using a release without lib/dist/hmr",
      );
    }
    if (!(await isPristineEmptyHome(homeDir))) {
      throw new Error(
        `cannot install a release without a carried image onto non-empty Home ${homeDir}`,
      );
    }
  }

  // Acquire Home lock BEFORE touching installDir so a live server immediately refuses the swap.
  const claim = hasCarried ? await acquireRootOwner(homeDir) : null;
  if (claim && !claim.ok) {
    const info = claim.existing ? ` (pid ${claim.existing.pid}, port ${claim.existing.port})` : "";
    throw new Error(
      `Home ${homeDir} is in use by a live PenguinHarness server${info}; stop it and retry.`,
    );
  }

  const oldDir = path.join(dest, `.old.${process.pid}`);
  const movedOld: string[] = [];
  const movedNew: string[] = [];
  let committed = false;

  try {
    await fsp.mkdir(dest, { recursive: true });
    await fsp.rm(oldDir, { recursive: true, force: true });
    await fsp.mkdir(oldDir, { mode: 0o755 });
    const journalPath = path.join(oldDir, ".swap-journal");
    const commitMarker = path.join(oldDir, ".committed");

    for (const d of INSTALL_DIRS) {
      const dst = path.join(dest, d);
      const src = path.join(stage, d);
      const hasOld = Boolean(await lstatOrNull(dst));
      const hasNew = Boolean(await lstatOrNull(src));
      if (!hasOld && !hasNew) continue;
      if (hasOld) {
        await fsp.rename(dst, path.join(oldDir, d));
        movedOld.push(d);
      }
      if (hasNew) {
        await fsp.appendFile(journalPath, `${d}\n`);
        await fsp.rename(src, dst);
        movedNew.push(d);
      }
    }

    if (hasCarried) {
      await layCarriedStore(path.join(dest, "lib", "dist", "hmr"), path.join(homeDir, "hmr"), {
        activation: randomUUID(),
      });
      await fsp.writeFile(commitMarker, "1\n", { flag: "wx", flush: true }).catch(() => {});
    } else {
      await fsp.writeFile(commitMarker, "1\n", { flag: "wx", flush: true });
    }
    committed = true;
    await fsp.rm(oldDir, { recursive: true, force: true }).catch(() => {});
    await updateBinLink(dest, binLink);
  } catch (err) {
    if (!committed) {
      for (const d of movedNew) {
        await fsp.rm(path.join(dest, d), { recursive: true, force: true }).catch(() => {});
      }
      for (const d of movedOld) {
        await fsp.rename(path.join(oldDir, d), path.join(dest, d)).catch(() => {});
      }
      await fsp.rm(oldDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  } finally {
    try {
      if (claim?.ok) claim.owner.release();
    } catch {
      // Best-effort unlock.
    }
  }
}
