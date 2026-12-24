/**
 * Stream npm tarballs into private staging directories. Strict archives may constrain
 * the top directory and share a collision tracker when composing several layouts.
 * Neither path resolves application entry points or executes package code.
 */
import { createReadStream, createWriteStream, type ReadStream, type WriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import * as tar from "tar";
import type { PackageManifest } from "./npm-requirement.js";
import { normalizedBins } from "./package-bin.js";

/** One regular file of the package, by its path inside the package. */
export interface TarballFile {
  data: Uint8Array;
  /** Any execute bit was set in the archive; written as 0o755, else 0o644. */
  executable: boolean;
}

/** Optional safety bounds enforced only when explicitly passed by a caller. */
export interface TarballLimits {
  maxUnpackedBytes?: number | undefined;
  maxFiles?: number | undefined;
}

/** Incremental O(N) case/Unicode and file-vs-directory collision tracker. */
export interface PathCollisionTracker {
  addDir(raw: string): [string, string] | null;
  addLeaf(raw: string): [string, string] | null;
  hasLeaf(raw: string): boolean;
}

/** Streaming extraction options extending {@link TarballLimits}. */
export interface ExtractTarballOptions extends TarballLimits {
  expectedTop?: string | undefined;
  symlinks?: "ignore" | "preserve" | undefined;
  allowedRoots?: readonly string[] | undefined;
  collisions?: PathCollisionTracker | undefined;
  requireGzip?: boolean | undefined;
  regularOnly?: ReadonlySet<string> | undefined;
  skipEntry?:
    | ((
        relPath: string,
        kind: "dir" | "file" | "symlink",
        entry: { size?: number | undefined; body: AsyncIterable<Uint8Array> },
      ) => Promise<boolean>)
    | undefined;
}

/** Summary returned by streaming tarball extraction into a staging directory. */
export interface ExtractedTarball {
  manifestText: string | null;
  hasBindingGyp: boolean;
  files: string[];
  symlinks?: string[];
}

/** The archive is refused; the message says why, naming the entry when one is to blame. */
export class TarballError extends Error {}

const READ_OPTIONS = { strict: true, maxDecompressionRatio: Infinity } as const;
const UNSAFE_PATH_RE = /[\0\\]|^\/|^[A-Za-z]:/;
const foldPath = (p: string): string => p.normalize("NFC").toLowerCase();
export function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const isWithinRoot = (rel: string, root: string): boolean =>
  rel === root || rel.startsWith(`${root}/`);
const isRegularTarEntry = (entry: tar.EntryData): boolean =>
  (entry.type === "File" || entry.type === "ContiguousFile") && !entry.path.endsWith("/");

function isAllowedInRoots(
  rel: string,
  kind: "dir" | "file" | "symlink",
  roots: readonly string[],
): boolean {
  return (
    roots.some((r) => rel.startsWith(`${r}/`)) ||
    (kind === "dir" && roots.some((r) => r === rel || r.startsWith(`${rel}/`)))
  );
}

/** Strips the archive's top segment and refuses unsafe paths; strict mode enforces exact syntax. */
function parseArchivePath(
  raw: string,
  expectedTop: string | undefined,
  strictKind?: "dir" | "file" | "symlink",
): string | null {
  const unsafe = (why: string) =>
    new TarballError(`the tarball's entry ${JSON.stringify(raw)} ${why}; nothing is installed`);
  if (!raw || raw.includes("\0")) throw unsafe("carries a NUL byte");
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw unsafe("is an absolute path");
  if (raw.includes("\\")) throw unsafe("carries a backslash");
  let segments: string[];
  if (strictKind !== undefined) {
    let norm = raw.startsWith("./") ? raw.slice(2) : raw;
    if (strictKind === "dir") norm = norm.endsWith("/") ? norm.slice(0, -1) : norm;
    else if (norm.endsWith("/")) throw unsafe("ends with /");
    segments = norm.split("/");
    if (segments.some((s) => !s || s === "." || s === "..")) {
      throw unsafe("climbs out of the package with ..");
    }
  } else {
    segments = raw.split("/").filter((s) => s !== "" && s !== ".");
    if (segments.includes("..")) throw unsafe("climbs out of the package with ..");
  }
  if (segments.some((s) => s.includes(":"))) throw unsafe("carries a colon");
  if (expectedTop !== undefined && segments[0] !== expectedTop) {
    throw new TarballError(`path ${JSON.stringify(raw)} outside ${expectedTop}/`);
  }
  const inside = segments.slice(1);
  if (inside.length === 0) {
    if (strictKind !== undefined && strictKind !== "dir") {
      throw new TarballError(`root ${segments[0] ?? ""} must be a directory`);
    }
    return null;
  }
  return inside.join("/");
}

function validateSymlinkTarget(
  target: string,
  insidePath: string,
  rootName: string,
  allowedRoots?: readonly string[],
): void {
  if (!target || UNSAFE_PATH_RE.test(target)) {
    throw new TarballError(`unsafe symlink target ${JSON.stringify(target)}`);
  }
  const stack = insidePath.split("/").slice(0, -1);
  for (const seg of target.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) throw new TarballError(`symlink escapes ${rootName}/`);
      stack.pop();
    } else {
      if (seg.includes(":")) throw new TarballError("symlink target contains colon");
      stack.push(seg);
    }
  }
  const resolvedRel = stack.join("/");
  if (
    !resolvedRel ||
    (allowedRoots !== undefined && !allowedRoots.some((r) => isWithinRoot(resolvedRel, r)))
  ) {
    throw new TarballError(`symlink enters disallowed target ${JSON.stringify(target)}`);
  }
}

async function verifyExtractedSymlinks(
  symlinks: readonly { relPath: string; target: string }[],
  destDir: string,
  rootLabel: string,
  allowedRoots?: readonly string[],
): Promise<void> {
  if (symlinks.length === 0) return;
  const realRoot = await fs.realpath(destDir);
  const assertReal = async (targetPath: string, label: string, allowRoot: boolean) => {
    let resolved: string;
    try {
      resolved = await fs.realpath(targetPath);
    } catch (err) {
      throw new TarballError(
        `staged symlink ${label} has invalid target: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if ((!allowRoot && resolved === realRoot) || !isSameOrInside(resolved, realRoot)) {
      throw new TarballError(`staged symlink ${label} escapes ${rootLabel}/`);
    }
    if (allowedRoots !== undefined && resolved !== realRoot) {
      const rel = path.relative(realRoot, resolved).split(path.sep).join("/");
      if (!allowedRoots.some((r) => isWithinRoot(rel, r))) {
        throw new TarballError(`staged symlink ${label} enters disallowed subtree ${rel}`);
      }
    }
  };
  const allowHopRoot = allowedRoots === undefined || allowedRoots.some((r) => !r.includes("/"));
  for (const { relPath, target } of symlinks) {
    const label = `${rootLabel}/${relPath}`;
    const linkAbs = path.join(realRoot, ...relPath.split("/"));
    const linkDir = path.dirname(linkAbs);
    const segs = target.split("/");
    for (let i = 0; i < segs.length; i += 1) {
      if (segs[i] === "..") {
        await assertReal(`${linkDir}/${segs.slice(0, i + 1).join("/")}`, label, allowHopRoot);
      }
    }
    await assertReal(linkAbs, label, false);
  }
}

const checksumError = () =>
  new TarballError("the tarball header checksum does not match; it is not installed");
const unpackedCapError = (maxUnpackedBytes: number) =>
  new TarballError(
    `the tarball unpacks to more than ${Math.round(maxUnpackedBytes / 1024 / 1024)} MB; it is not installed`,
  );
const collisionError = ([a, b]: [string, string]) =>
  new TarballError(
    `the tarball's entries ${JSON.stringify(a)} and ${JSON.stringify(b)} would land on one path on some file systems; it is not installed`,
  );

function isNoEntries(err: unknown): boolean {
  const e = err as { tarCode?: unknown; message?: unknown } | null;
  return (
    e?.tarCode === "TAR_BAD_ARCHIVE" &&
    typeof e.message === "string" &&
    /unrecognized archive format/i.test(e.message)
  );
}

function mapTarError(err: unknown, gzipped: boolean): TarballError {
  if (err instanceof TarballError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (
    typeof code === "string" &&
    (code.startsWith("Z_") || code === "ERR_ZLIB_INITIALIZATION_FAILED")
  ) {
    return new TarballError(
      `the tarball is not a readable gzip archive (${msg}); it is not installed`,
    );
  }
  if (/checksum/i.test(msg)) return checksumError();
  if (/truncated|unexpected eof|premature|cut off/i.test(msg)) {
    return new TarballError("the tarball is truncated; it is not installed");
  }
  if (gzipped && /zlib|gzip|incorrect header|unexpected end/i.test(msg)) {
    return new TarballError(
      `the tarball is not a readable gzip archive (${msg}); it is not installed`,
    );
  }
  return new TarballError(`the tarball could not be read (${msg}); it is not installed`);
}

/** Incremental O(N) case/Unicode and file-vs-directory collision tracker. */
export function createCollisionTracker(strictUnique = false): PathCollisionTracker {
  const files = new Map<string, string>();
  const dirs = new Map<string, string>();
  const trackDir = (raw: string, ownerRaw: string): [string, string] | null => {
    const folded = foldPath(raw);
    const existingFile = files.get(folded);
    if (existingFile !== undefined) return [existingFile, ownerRaw];
    const existingDir = dirs.get(folded);
    if (strictUnique && existingDir !== undefined && existingDir !== raw) return [existingDir, raw];
    if (existingDir === undefined) dirs.set(folded, strictUnique ? raw : ownerRaw);
    return null;
  };
  return {
    hasLeaf: (raw) => files.has(foldPath(raw)),
    addDir(raw) {
      const parts = raw.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const hit = trackDir(parts.slice(0, i).join("/"), raw);
        if (hit !== null) return hit;
      }
      return trackDir(raw, raw);
    },
    addLeaf(raw) {
      const folded = foldPath(raw);
      const seen = files.get(folded);
      if (seen !== undefined && (strictUnique || seen !== raw)) return [seen, raw];
      const underDir = dirs.get(folded);
      if (underDir !== undefined) return [raw, underDir];
      const parts = raw.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const hit = trackDir(parts.slice(0, i).join("/"), raw);
        if (hit !== null) return hit;
      }
      files.set(folded, raw);
      return null;
    },
  };
}

/** Two of `paths` that a file system would take for one (case/Unicode or file-vs-dir collision). */
export function collidingPaths(paths: Iterable<string>): [string, string] | null {
  const tracker = createCollisionTracker(false);
  for (const raw of paths) {
    const hit = tracker.addLeaf(raw);
    if (hit !== null) return hit;
  }
  return null;
}

const inflateBound = (maxUnpackedBytes: number): number => 4 * maxUnpackedBytes + 1024 * 1024;

// Charge bytes as tar delivers them: a truncated body can be shorter than its header.
function unpackedCounter(limit?: number) {
  let total = 0;
  return (bytes: number) => {
    total += bytes;
    if (limit !== undefined && total > limit) throw unpackedCapError(limit);
  };
}

function checkFileCount(count: number, limit?: number) {
  if (limit !== undefined && count > limit) {
    throw new TarballError(`the tarball carries more than ${limit} files; it is not installed`);
  }
}

/** Synchronous in-memory parser of regular files inside a package tarball (gzipped or plain). */
export function readPackageTarball(
  archive: Uint8Array,
  { maxUnpackedBytes, maxFiles }: TarballLimits = {},
): Map<string, TarballFile> {
  if (archive.byteLength === 0) throw new TarballError("the tarball is empty; it is not installed");
  const gzipped = archive.byteLength >= 2 && archive[0] === 0x1f && archive[1] === 0x8b;
  let plain: Uint8Array = archive;
  if (gzipped) {
    try {
      plain = gunzipSync(
        archive,
        maxUnpackedBytes === undefined ? {} : { maxOutputLength: inflateBound(maxUnpackedBytes) },
      );
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "ERR_BUFFER_TOO_LARGE") {
        throw unpackedCapError(maxUnpackedBytes!);
      }
      throw mapTarError(err, true);
    }
  } else if (maxUnpackedBytes !== undefined && archive.byteLength > maxUnpackedBytes) {
    throw unpackedCapError(maxUnpackedBytes);
  }
  const rem = plain.byteLength % 512;
  if (rem !== 0 && plain.subarray(plain.byteLength - rem).some((b) => b !== 0)) {
    throw new TarballError("the tarball is truncated; it is not installed");
  }

  const files = new Map<string, TarballFile>();
  const charge = unpackedCounter(maxUnpackedBytes);
  let sawValidEntry = false;
  try {
    for (const entry of tar.entriesSync(plain, READ_OPTIONS)) {
      sawValidEntry = true;
      charge(512);
      const inside = parseArchivePath(entry.path, undefined);
      if (inside === null || !isRegularTarEntry(entry)) continue;
      const chunks: Uint8Array[] = [];
      for (const chunk of entry.body) {
        charge(chunk.byteLength);
        chunks.push(chunk.slice());
      }
      files.set(inside, {
        data: chunks.length === 1 ? chunks[0]! : new Uint8Array(Buffer.concat(chunks)),
        executable: ((entry.mode ?? 0) & 0o111) !== 0,
      });
      checkFileCount(files.size, maxFiles);
    }
  } catch (err) {
    if (!sawValidEntry && isNoEntries(err)) {
      if (!plain.some((b) => b !== 0)) return files;
      throw checksumError();
    }
    throw mapTarError(err, gzipped);
  }
  if (!sawValidEntry && plain.some((b) => b !== 0)) throw checksumError();
  const collision = collidingPaths(files.keys());
  if (collision !== null) throw collisionError(collision);
  return files;
}

async function probeTarballFile(filePath: string): Promise<{ gzipped: boolean; size: number }> {
  const probe = Buffer.alloc(2);
  let probeBytes = 0;
  let size = 0;
  const fh = await fs.open(filePath, "r");
  try {
    size = (await fh.stat()).size;
    probeBytes = (await fh.read(probe, 0, 2, 0)).bytesRead;
  } finally {
    await fh.close();
  }
  if (probeBytes === 0) throw new TarballError("the tarball is empty; it is not installed");
  return { gzipped: probeBytes >= 2 && probe[0] === 0x1f && probe[1] === 0x8b, size };
}

function waitForClose(stream: NodeJS.EventEmitter): Promise<void> {
  return new Promise<void>((done) => stream.once("close", done));
}

async function closeInput(stream: ReadStream) {
  stream.destroy();
  if (!stream.closed) await waitForClose(stream);
}

function waitForDrain(ws: WriteStream, failed: () => Error | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      ws.off("close", onClose);
      resolve();
    };
    const onClose = () => {
      ws.off("drain", onDrain);
      reject(failed() ?? new Error("the file closed before it was written"));
    };
    ws.once("drain", onDrain);
    ws.once("close", onClose);
  });
}

function classifyStrictEntry(entry: tar.EntryData): "dir" | "file" | "symlink" {
  const entrySize = entry.size ?? 0;
  if (entry.type === "Directory") {
    if (entrySize !== 0) throw new TarballError("directory with non-zero size");
    return "dir";
  }
  if (entry.type === "File" || entry.type === "ContiguousFile") {
    return entry.path.endsWith("/") && entrySize === 0 ? "dir" : "file";
  }
  if (entry.type === "SymbolicLink") {
    if (entrySize !== 0) throw new TarballError("symlink with non-zero size");
    return "symlink";
  }
  throw new TarballError(`unsupported tar member type ${JSON.stringify(entry.type)}`);
}

/**
 * Streams a gzipped or plain tarball from disk directly into `destDir` in O(1) memory with
 * backpressure. Settles only once every opened write stream is closed.
 */
export async function extractTarballToDirectory(
  filePath: string,
  destDir: string,
  {
    maxUnpackedBytes,
    maxFiles,
    expectedTop,
    symlinks = "ignore",
    allowedRoots,
    collisions: sharedCollisions,
    requireGzip = false,
    regularOnly,
    skipEntry,
  }: ExtractTarballOptions = {},
): Promise<ExtractedTarball> {
  const { gzipped, size } = await probeTarballFile(filePath);
  if (requireGzip && !gzipped) {
    throw new TarballError("the tarball is not a readable gzip archive; it is not installed");
  }
  if (!gzipped && maxUnpackedBytes !== undefined && size > maxUnpackedBytes) {
    throw unpackedCapError(maxUnpackedBytes);
  }
  const preserveLinks = symlinks === "preserve";
  const directoryMode = preserveLinks ? 0o755 : 0o777;
  const resolvedDest = path.resolve(destDir);
  await fs.mkdir(resolvedDest, { recursive: true, mode: directoryMode });

  let sawValidEntry = false;
  const charge = unpackedCounter(maxUnpackedBytes);
  let manifestChunks: Uint8Array[] | null = null;
  let hasBindingGyp = false;
  const extractedFiles = new Set<string>();
  const trackedSymlinks: Array<{ relPath: string; target: string }> = [];
  const collisions = sharedCollisions ?? createCollisionTracker(preserveLinks);
  const fileStream = createReadStream(filePath);
  // A writer can be .closed before its final error and close events are delivered.
  // Track it until the event, not just until end() or descriptor closure.
  const pending = new Set<WriteStream>();
  let writeError: Error | null = null;
  const rootLabel = expectedTop ?? "package";

  try {
    for await (const entry of tar.entries(fileStream, READ_OPTIONS)) {
      if (writeError !== null) throw writeError;
      sawValidEntry = true;
      charge(512);

      const kind: "dir" | "file" | "symlink" = preserveLinks ? classifyStrictEntry(entry) : "file";
      const inside = parseArchivePath(entry.path, expectedTop, preserveLinks ? kind : undefined);
      if (inside === null || (!preserveLinks && !isRegularTarEntry(entry))) continue;

      if (preserveLinks && skipEntry !== undefined && (await skipEntry(inside, kind, entry))) {
        continue;
      }
      if (allowedRoots !== undefined && !isAllowedInRoots(inside, kind, allowedRoots)) {
        throw new TarballError(`path ${rootLabel}/${inside} is outside allowed roots`);
      }
      if (regularOnly !== undefined) {
        const segs = inside.split("/");
        for (let i = 1; i < segs.length; i += 1) {
          const anc = segs.slice(0, i).join("/");
          if (regularOnly.has(foldPath(anc))) {
            throw new TarballError(`${rootLabel}/${anc} must be a regular file`);
          }
        }
        if (regularOnly.has(foldPath(inside)) && kind !== "file") {
          throw new TarballError(`${rootLabel}/${inside} must be a regular file`);
        }
      }
      const collision = kind === "dir" ? collisions.addDir(inside) : collisions.addLeaf(inside);
      if (collision !== null) throw collisionError(collision);

      const target = path.join(resolvedDest, ...inside.split("/"));
      if (!target.startsWith(resolvedDest + path.sep)) {
        throw new TarballError(
          `the tarball's entry ${JSON.stringify(inside)} leaves its directory; nothing is installed`,
        );
      }
      if (kind === "dir") {
        await fs.mkdir(target, { recursive: true, mode: directoryMode });
        continue;
      }
      if (kind === "symlink") {
        const linkTarget = entry.linkpath ?? "";
        validateSymlinkTarget(linkTarget, inside, rootLabel, allowedRoots);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: directoryMode });
        await fs.symlink(linkTarget, target);
        trackedSymlinks.push({ relPath: inside, target: linkTarget });
        continue;
      }

      extractedFiles.add(inside);
      checkFileCount(extractedFiles.size, maxFiles);
      if (inside === "binding.gyp") hasBindingGyp = true;
      const isManifest = inside === "package.json";
      if (isManifest) manifestChunks = [];

      await fs.mkdir(path.dirname(target), { recursive: true, mode: directoryMode });
      const mode = ((entry.mode ?? 0) & 0o111) !== 0 ? 0o755 : 0o644;
      const ws = createWriteStream(target, preserveLinks ? { flags: "wx", mode } : { mode });
      pending.add(ws);
      ws.once("close", () => pending.delete(ws));
      ws.on("error", (err) => {
        writeError ??= err;
      });
      for await (const chunk of entry.body) {
        if (writeError !== null) throw writeError;
        charge(chunk.byteLength);
        if (isManifest) manifestChunks?.push(chunk.slice());
        if (!ws.write(chunk)) await waitForDrain(ws, () => writeError);
      }
      ws.end();
    }
    await Promise.all(Array.from(pending, waitForClose));
    if (writeError !== null) throw writeError;
    if (preserveLinks) {
      await verifyExtractedSymlinks(trackedSymlinks, resolvedDest, rootLabel, allowedRoots);
    }
  } catch (err) {
    for (const ws of pending) ws.destroy();
    await Promise.all([closeInput(fileStream), ...Array.from(pending, waitForClose)]);
    if (!sawValidEntry && isNoEntries(err)) throw checksumError();
    throw mapTarError(err, gzipped);
  }
  await closeInput(fileStream);
  if (!sawValidEntry && size > 0) throw checksumError();
  return {
    manifestText: manifestChunks === null ? null : Buffer.concat(manifestChunks).toString("utf8"),
    hasBindingGyp,
    files: [...extractedFiles],
    ...(preserveLinks ? { symlinks: trackedSymlinks.map((s) => s.relPath) } : {}),
  };
}

/** Streams a tarball from disk in O(1) memory to extract only package-root `package.json` text. */
export async function readTarballPackageJson(filePath: string): Promise<string | null> {
  const { gzipped } = await probeTarballFile(filePath);
  const fileStream = createReadStream(filePath);
  try {
    for await (const entry of tar.entries(fileStream, READ_OPTIONS)) {
      if (parseArchivePath(entry.path, undefined) === "package.json" && isRegularTarEntry(entry)) {
        return Buffer.from(await entry.bytes()).toString("utf8");
      }
    }
    return null;
  } catch (err) {
    throw mapTarError(err, gzipped);
  } finally {
    await closeInput(fileStream);
  }
}

/** Unpack the requested package. The caller still decides whether it can run without npm. */
export async function extractPackage(
  file: string,
  dir: string,
  expectedName: string,
  expectedVersion: string | null,
  options: ExtractTarballOptions = {},
) {
  const extracted = await extractTarballToDirectory(file, dir, options);
  let manifest: PackageManifest | null = null;
  try {
    manifest =
      extracted.manifestText === null
        ? null
        : (JSON.parse(extracted.manifestText) as PackageManifest);
  } catch {
    manifest = null;
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new TarballError(`the tarball carries no readable package.json; it is not installed`);
  }
  const version = typeof manifest.version === "string" ? manifest.version : "";
  const targetVersion = expectedVersion ?? version;
  if (manifest.name !== expectedName || manifest.version !== targetVersion) {
    throw new TarballError(
      `the tarball's package.json says ${JSON.stringify(manifest.name)}@${JSON.stringify(manifest.version)}, not the ${expectedName}@${targetVersion} that was asked for; it is not installed`,
    );
  }
  return { ...extracted, manifest, version };
}

/** Use the same npm bin normalization for registry and pinned-release installs. */
export async function markPackageBins(
  stagedDir: string,
  manifest: PackageManifest,
  files: string[],
) {
  for (const target of Object.values(normalizedBins(manifest, { files }))) {
    const file = path.join(stagedDir, ...target.split("/"));
    await fs.chmod(file, 0o755).catch(() => undefined);
  }
}
