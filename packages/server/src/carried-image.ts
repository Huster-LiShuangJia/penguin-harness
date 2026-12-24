/**
 * Unified Home active selection (`<root>/hmr`): one authoritative selection per Home.
 *
 * - Ordinary launch (`syncCarriedImage`): seeds an empty Home once, keeps any valid existing
 *   selection regardless of carrier, and repairs missing files only from the same image.
 * - Explicit activation (`activateWhileOwned` / `activateCarriedImage`): commits a staged carried
 *   image into `<root>/hmr` while holding `<root>/server.owner`.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  inspectCarriedSelection,
  layCarriedStore,
  type CarriedSource,
} from "@prismshadow/penguin-library-machine/carried-store";
import { acquireRootOwner, type ServerLock } from "./lock.js";
export { carriedStore as carriedBody } from "@prismshadow/penguin-library-machine/install-server";

export type SyncOutcome =
  | { kind: "copied"; source: CarriedSource }
  | { kind: "kept"; reason: "existing" }
  | { kind: "broken"; reason: string }
  | { kind: "absent"; reason: "no-body" }
  | { kind: "failed"; detail: string };

export type ActivateOutcome =
  | { kind: "activated"; source: CarriedSource }
  | { kind: "busy"; existing: ServerLock | null }
  | { kind: "absent"; reason: "no-body" }
  | { kind: "failed"; detail: string };

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Ordinary launch fills an empty Home or repairs its files, never switching to another release. */
export async function syncCarriedImage(root: string, dir: string | null): Promise<SyncOutcome> {
  const home = path.resolve(root);
  const selection = await inspectCarriedSelection(home);
  if (selection.kind === "broken") return selection;
  const repair = selection.kind === "incomplete" ? selection.manifest : undefined;
  const selected = repair?.source as Partial<CarriedSource> | undefined;
  if (selection.kind !== "none" && selected?.channel !== "shipped-image") {
    return { kind: "kept", reason: "existing" };
  }
  if (dir === null || !fs.existsSync(dir)) return { kind: "absent", reason: "no-body" };
  try {
    return {
      kind: "copied",
      source: await layCarriedStore(dir, path.join(home, "hmr"), { repair }),
    };
  } catch (err) {
    return { kind: "failed", detail: errMsg(err) };
  }
}

/** Commit carried image while caller already holds `<root>/server.owner`. */
export async function activateWhileOwned(
  root: string,
  dir: string,
  options?: { commitMarker?: string; activation?: string },
): Promise<CarriedSource> {
  const source = await layCarriedStore(dir, path.join(path.resolve(root), "hmr"), {
    activation: options?.activation,
  });
  if (options?.commitMarker) {
    await fsp.writeFile(options.commitMarker, "1\n", { flag: "wx", flush: true }).catch(() => {});
  }
  return source;
}

/** Explicit carried-image activation onto a stopped Home, serialized on `<root>/server.owner`. */
export async function activateCarriedImage(
  root: string,
  dir: string | null,
  options?: { commitMarker?: string; activation?: string },
): Promise<ActivateOutcome> {
  const home = path.resolve(root);
  if (dir === null || !fs.existsSync(dir)) return { kind: "absent", reason: "no-body" };
  const claim = await acquireRootOwner(home);
  if (!claim.ok) return { kind: "busy", existing: claim.existing };
  try {
    const source = await activateWhileOwned(home, dir, options);
    return { kind: "activated", source };
  } catch (err) {
    return { kind: "failed", detail: errMsg(err) };
  } finally {
    try {
      claim.owner.release();
    } catch {
      // Best-effort unlock.
    }
  }
}
