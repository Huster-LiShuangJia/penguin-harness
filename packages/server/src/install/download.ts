import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { atomicWriteStream } from "@prismshadow/penguin-core/atomic-write";
import { isSameOrInside } from "@prismshadow/penguin-library-plugin/tarball";
import type { ManifestEntry } from "./manifest.js";

const MAX_REDIRECTS = 5;
const MAX_SYMLINK_HOPS = 40;
const isLoopback = (h: string): boolean =>
  h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | null)?.code;
export async function lstatOrNull(
  targetPath: string,
  allowNotDir = false,
): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(targetPath);
  } catch (err) {
    const code = errCode(err);
    if (code === "ENOENT" || (allowNotDir && code === "ENOTDIR")) return null;
    throw err;
  }
}

async function resolvePhysicalPath(targetPath: string, depth = 0): Promise<string> {
  if (depth > MAX_SYMLINK_HOPS) throw new Error(`too many symlink levels: ${targetPath}`);
  const abs = path.resolve(targetPath);
  try {
    return await fsp.realpath(abs);
  } catch (err) {
    if (errCode(err) !== "ENOENT") throw err;
  }
  if ((await lstatOrNull(abs))?.isSymbolicLink()) {
    return resolvePhysicalPath(path.resolve(path.dirname(abs), await fsp.readlink(abs)), depth + 1);
  }
  const parent = path.dirname(abs);
  return parent === abs
    ? abs
    : path.join(await resolvePhysicalPath(parent, depth), path.basename(abs));
}

export async function assertPhysicallyDisjoint(
  stagePath: string,
  cachePath: string,
): Promise<void> {
  const [realStage, realCache] = await Promise.all([
    resolvePhysicalPath(stagePath),
    resolvePhysicalPath(cachePath),
  ]);
  const [stageSt, cacheSt] = await Promise.all([lstatOrNull(realStage), lstatOrNull(realCache)]);
  if (
    isSameOrInside(realStage, realCache) ||
    isSameOrInside(realCache, realStage) ||
    (stageSt && cacheSt && stageSt.dev === cacheSt.dev && stageSt.ino === cacheSt.ino)
  ) {
    throw new Error("STAGE_DIR and CACHE_DIR must be physically disjoint");
  }
}

function isAllowedUrl(url: URL, allowLoopbackHttp: boolean): boolean {
  return (
    !url.username &&
    !url.password &&
    (url.protocol === "https:" ||
      (allowLoopbackHttp && url.protocol === "http:" && isLoopback(url.hostname)))
  );
}

export function validateRegistryBase(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid REGISTRY_BASE URL: ${raw}`);
  }
  const allowLoopbackHttp = url.protocol === "http:" && isLoopback(url.hostname);
  if (!isAllowedUrl(url, allowLoopbackHttp) || url.search || url.hash) {
    throw new Error(
      `REGISTRY_BASE must be https:// (or loopback http://) without credentials or query: ${raw}`,
    );
  }
  return url.toString().replace(/\/+$/, "");
}

async function sha512OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha512");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return `sha512-${hash.digest("base64")}`;
}

async function fetchRelease(url: URL, signal?: AbortSignal): Promise<Response> {
  const loopback = url.protocol === "http:" && isLoopback(url.hostname);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedUrl(url, loopback)) throw new Error(`refused release URL: ${url}`);
    const res = await fetch(url, { redirect: "manual", signal });
    if (res.ok && res.body) return res;
    await res.body?.cancel().catch(() => {});
    const location = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !location) {
      throw new Error(`failed to fetch ${url} (HTTP ${res.status})`);
    }
    if (loopback) throw new Error(`refused HTTP redirect (${res.status}) for loopback URL: ${url}`);
    url = new URL(location, url);
  }
  throw new Error("too many redirects fetching release");
}

export async function readManifestBytes(spec: string): Promise<Uint8Array> {
  if (!spec.includes("://")) return fsp.readFile(spec);
  const url = new URL(spec);
  if (url.protocol === "file:") return fsp.readFile(url);
  const response = await fetchRelease(url, AbortSignal.timeout(30_000));
  return new Uint8Array(await response.arrayBuffer());
}

export async function ensureVerifiedBlob(
  entry: ManifestEntry,
  registry: string,
  cacheDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const file = path.join(cacheDir, `sha512-${entry.blobKey}.tgz`);
  const cached = await lstatOrNull(file);
  if (cached?.isFile() && (await sha512OfFile(file)) === entry.integrity) return file;
  await atomicWriteStream(
    file,
    async (writer) => {
      const url = new URL(`${registry}/blob/v1/sha512:${entry.blobKey}`);
      const res = await fetchRelease(url, signal);
      const hash = createHash("sha512");
      for await (const chunk of res.body!) {
        hash.update(chunk);
        await writer.write(chunk);
      }
      if (`sha512-${hash.digest("base64")}` !== entry.integrity) {
        throw new Error(`SHA-512 mismatch for ${entry.name}@${entry.version}`);
      }
      // rename replaces stale files and symlinks, but not a directory left at the cache key.
      if (cached?.isDirectory()) await fsp.rm(file, { recursive: true, force: true });
    },
    { mode: 0o644 & ~process.umask() },
  );
  return file;
}
