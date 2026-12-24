import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import * as tar from "tar";
import { packInstaller } from "../pack-installer.mjs";

const execFileAsync = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TARGET = `${process.platform}-${process.arch}`;
const SERVER_DIST_REL = "lib/node_modules/@prismshadow/penguin-server/dist";

async function packDirTgz(rootDir, topName) {
  const tmpFile = path.join(path.dirname(rootDir), `${topName}-${Date.now()}-${Math.random()}.tgz`);
  await tar.c({ gzip: true, cwd: path.dirname(rootDir), file: tmpFile }, [path.basename(rootDir)]);
  const bytes = await fs.readFile(tmpFile);
  await fs.rm(tmpFile, { force: true });
  const digest = createHash("sha512").update(bytes).digest();
  return {
    bytes,
    integrity: `sha512-${digest.toString("base64")}`,
    blobKey: digest.toString("base64url"),
  };
}

/** Build a realistic minimal release fixture backed by the real built `install-release.js` and `onboarding/app.js`. */
async function createReleaseFixture(baseDir, opts = {}) {
  const blobs = new Map();
  const packages = [];
  const addPkg = async (role, name, version, topDir, buildFiles) => {
    const stage = await fs.mkdtemp(path.join(baseDir, `pkg-${role}-`));
    const root = path.join(stage, topDir);
    await fs.mkdir(root, { recursive: true });
    await buildFiles(root);
    const packed = await packDirTgz(root, topDir);
    blobs.set(packed.blobKey, packed.bytes);
    packages.push({ role, name, version, integrity: packed.integrity });
    return { role, name, version, integrity: packed.integrity, blobKey: packed.blobKey };
  };

  // 1. Runtime: real local Node binary wrapped as a standard runtime npm package.
  const runtime = await addPkg(
    "runtime",
    `@prismshadow/penguin-runtime-node-${TARGET}`,
    "24.18.0",
    "package",
    async (root) => {
      await fs.mkdir(path.join(root, "bin"), { recursive: true });
      await fs.copyFile(process.execPath, path.join(root, "bin", "node"));
      await fs.chmod(path.join(root, "bin", "node"), 0o755);
      await fs.writeFile(
        path.join(root, "package.json"),
        JSON.stringify({
          name: `@prismshadow/penguin-runtime-node-${TARGET}`,
          version: "24.18.0",
          os: [process.platform],
          cpu: [process.arch],
          bin: { node: "bin/node" },
          penguin: {
            kind: "runtime",
            runtime: "node",
            executable: "bin/node",
            arch: [process.arch],
          },
        }),
      );
    },
  );

  // 2. Host: real built dist/install-release.js + minimal real server/onboarding harness (no CLI!).
  const serverDistSrc = path.join(REPO, "packages/server/dist");
  const serverNmSrc = path.join(REPO, "packages/server/node_modules");
  const host = await addPkg(
    "host",
    `@prismshadow/penguin-host-${TARGET}`,
    "0.2.23",
    "penguin",
    async (root) => {
      await fs.writeFile(
        path.join(root, "package-manifest.json"),
        JSON.stringify({ schemaVersion: 1, target: TARGET }),
      );
      await fs.mkdir(path.join(root, SERVER_DIST_REL, "app-plugins"), { recursive: true });
      await fs.writeFile(
        path.join(root, "lib", "package.json"),
        JSON.stringify({ name: "penguin-host-fixture", version: "0.2.23", type: "module" }),
      );
      await fs.writeFile(
        path.join(root, SERVER_DIST_REL, "app-plugins", "package.json"),
        JSON.stringify({
          private: true,
          dependencies: { "@prismshadow/penguin-library-setting": "0.2.23" },
        }),
      );
      // Copy real built server dist + runtime deps so `install-release.js` and `index.js --onboard` run natively!
      for (const f of await fs.readdir(serverDistSrc)) {
        if (f === "app-plugins" || f === "docs") continue;
        await fs.cp(path.join(serverDistSrc, f), path.join(root, SERVER_DIST_REL, f), {
          recursive: true,
        });
      }
      await fs.writeFile(
        path.join(root, "lib", "node_modules", "@prismshadow", "penguin-server", "package.json"),
        JSON.stringify({ name: "@prismshadow/penguin-server", version: "0.2.23", type: "module" }),
      );
      // Link workspace node_modules needed by real built server dist (tar, semver, es-module-lexer, hono, etc.)
      // Copy @prismshadow/penguin-core dist + package.json (workspace package, not pnpm virtual store).
      const coreDst = path.join(root, "lib", "node_modules", "@prismshadow", "penguin-core");
      await fs.mkdir(coreDst, { recursive: true });
      await fs.copyFile(
        path.join(REPO, "packages/core/package.json"),
        path.join(coreDst, "package.json"),
      );
      await fs.cp(path.join(REPO, "packages/core/dist"), path.join(coreDst, "dist"), {
        recursive: true,
      });

      // BFS-copy npm deps and their transitive pnpm virtual-store siblings into lib/node_modules.
      const seenReal = new Set();
      const copyNpmTree = async (pkgPath) => {
        const real = await fs.realpath(pkgPath);
        if (seenReal.has(real) || !real.includes(`${path.sep}.pnpm${path.sep}`)) return;
        seenReal.add(real);
        const parentNm = path.basename(path.dirname(real)).startsWith("@")
          ? path.dirname(path.dirname(real))
          : path.dirname(real);
        for (const entry of await fs.readdir(parentNm)) {
          if (entry === ".bin" || entry.startsWith("@prismshadow")) continue;
          const src = path.join(parentNm, entry);
          const dst = path.join(root, "lib", "node_modules", entry);
          if (entry.startsWith("@")) {
            await fs.mkdir(dst, { recursive: true });
            for (const sub of await fs.readdir(src)) {
              const subSrc = path.join(src, sub);
              const subDst = path.join(dst, sub);
              if (!(await fs.lstat(subDst).catch(() => null))) {
                await fs.cp(subSrc, subDst, { recursive: true, dereference: true });
              }
              await copyNpmTree(subSrc);
            }
          } else {
            if (!(await fs.lstat(dst).catch(() => null))) {
              await fs.cp(src, dst, { recursive: true, dereference: true });
            }
            await copyNpmTree(src);
          }
        }
      };
      for (const dep of ["es-module-lexer", "fs-native-extensions", "hono", "semver", "tar"]) {
        await copyNpmTree(path.join(serverNmSrc, dep));
      }
      await copyNpmTree(path.join(REPO, "packages/core/node_modules/arktype"));
      // Replace index.js with a lightweight real BoundServer + HmrHost + real Onboarding app runner
      // so the test exercises real bindServer(), real HmrHost, real runOnboardingApp(), and real
      // same-port/same-PID switch to manifest.main without booting SQLite/21 libraries.
      if (opts.lightweightServer) {
        const indexPath = path.join(root, SERVER_DIST_REL, "index.js");
        const onboardingChunk = (await fs.readdir(path.join(root, SERVER_DIST_REL))).find((f) =>
          /^app-.*\.js$/.test(f),
        );
        assert.ok(onboardingChunk, "expected built lazy onboarding chunk in server dist");
        await fs.writeFile(
          indexPath,
          `
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { acquireRootOwner } from "./lock.js";
const onboardMod = await import("./${onboardingChunk}");
const home = process.env.PENGUIN_HOME;
const claim = await acquireRootOwner(home);
if (!claim.ok) { console.error("RootInUse"); process.exit(3); }
let target = null;
const srv = http.createServer(async (req, res) => {
  if (!target) { res.writeHead(503).end("starting"); return; }
  const url = new URL(req.url || "/", "http://" + (req.headers.host || "localhost"));
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(",") : v);
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c))); });
  const resp = await target.fetch(new Request(url, { method: req.method, headers, body }), { incoming: req });
  res.writeHead(resp.status, Object.fromEntries(resp.headers.entries()));
  res.end(Buffer.from(await resp.arrayBuffer()));
});
await new Promise((r) => srv.listen(Number(process.env.PORT || 0), process.env.HOST || "127.0.0.1", r));
const port = srv.address().port;
claim.owner.publish({ pid: process.pid, port, startedAt: new Date().toISOString() });
const bound = {
  port,
  listeners: [srv],
  serve(next) { target = next; },
  async close() { await new Promise((r) => srv.close(r)); claim.owner.release(); },
};
let shuttingDown = false;
const signals = {
  setShutdown() {},
  requestShutdown(_sig, code = 0) { shuttingDown = true; bound.close().finally(() => process.exit(code)); },
  isShuttingDown: () => shuttingDown,
};
process.on("SIGTERM", () => signals.requestShutdown("SIGTERM", 0));
process.on("SIGINT", () => signals.requestShutdown("SIGINT", 0));
const fakeHost = {
  currentImplId: () => "hmr-v1",
  waitIdle: async () => {},
  probe: () => ({ ok: true, id: "hmr-v1" }),
};
if (process.argv.includes("--onboard")) {
  await onboardMod.runOnboardingApp(bound, fakeHost, home, signals);
}
const harnessJson = JSON.parse(fs.readFileSync(path.join(home, "hmr", "harness.json"), "utf8"));
bound.serve({
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/index.html") {
      return new Response("<!doctype html><html><body>Harness Ready</body></html>", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (pathname === "/api/test/state") {
      return Response.json({
        pid: process.pid,
        port,
        image: harnessJson.source?.image ?? null,
        hasActivation: Boolean(harnessJson.installActivation?.id),
      });
    }
    return new Response("ok");
  },
});
console.log("HARNESS_READY port=" + port + " pid=" + process.pid);
`,
        );
      }
    },
  );

  // 3. Web package
  await addPkg("web", "@prismshadow/penguin-web", "0.2.23", "penguin", async (root) => {
    await fs.writeFile(
      path.join(root, "package-manifest.json"),
      JSON.stringify({ schemaVersion: 1, target: TARGET }),
    );
    await fs.mkdir(path.join(root, "web"), { recursive: true });
    await fs.writeFile(path.join(root, "web", "index.html"), "<html>web</html>");
  });

  // 4. Library package (Setting)
  const setting = await addPkg(
    "library",
    "@prismshadow/penguin-library-setting",
    "0.2.23",
    "package",
    async (root) => {
      await fs.writeFile(
        path.join(root, "package.json"),
        JSON.stringify({
          name: "@prismshadow/penguin-library-setting",
          version: "0.2.23",
          type: "module",
          exports: { ".": "./dist/index.js" },
        }),
      );
      await fs.mkdir(path.join(root, "dist"), { recursive: true });
      await fs.writeFile(path.join(root, "dist", "index.js"), "export const setting = true;\n");
    },
  );

  // 5. Asset package (carried HMR store)
  if (opts.includeCarried !== false) {
    await addPkg("asset", "@prismshadow/penguin-assets-hmr", "0.2.23", "penguin", async (root) => {
      await fs.writeFile(
        path.join(root, "package-manifest.json"),
        JSON.stringify({ schemaVersion: 1, target: TARGET }),
      );
      const hmr = path.join(root, "lib", "dist", "hmr");
      await fs.mkdir(path.join(hmr, "store", "platform"), { recursive: true });
      await fs.mkdir(path.join(hmr, "store", "cli"), { recursive: true });
      await fs.mkdir(path.join(hmr, "store", "web"), { recursive: true });
      await fs.mkdir(path.join(hmr, "store", "assets", "a1"), { recursive: true });
      await fs.writeFile(
        path.join(hmr, "store", "platform", "p1.mjs"),
        "export const hotPlatform = { version: 1 };\n",
      );
      await fs.writeFile(
        path.join(hmr, "store", "cli", "c1.mjs"),
        "export async function cli() {}\n",
      );
      await fs.writeFile(
        path.join(hmr, "store", "web", "w1.json.gz"),
        gzipSync(JSON.stringify({ files: { "index.html": "<html>ok</html>" } })),
      );
      await fs.writeFile(
        path.join(hmr, "harness.json"),
        JSON.stringify({
          platform: { bundle: "store/platform/p1.mjs" },
          cli: { bundle: "store/cli/c1.mjs" },
          web: { manifest: "store/web/w1.json.gz" },
          assets: { dir: "store/assets/a1" },
          source: { repo: "test", revision: "rev1" },
        }),
      );
    });
  }

  const manifest = {
    schemaVersion: 1,
    version: "0.2.23",
    target: TARGET,
    main: host.name,
    packages,
  };
  const manifestPath = path.join(baseDir, "manifest.json");
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return { manifestPath, blobs, runtime, host, setting };
}

async function startRegistry(blobs, hooks = {}) {
  const hits = new Map();
  const server = http.createServer((req, res) => {
    const match = /^\/blob\/v1\/sha512:([A-Za-z0-9_-]+)$/.exec(req.url || "");
    if (!match) return res.writeHead(404).end();
    const key = match[1];
    hits.set(key, (hits.get(key) || 0) + 1);
    if (hooks.onBlob) {
      const handled = hooks.onBlob(key, req, res);
      if (handled) return;
    }
    const bytes = blobs.get(key);
    if (!bytes) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Build a PATH without node/npm so install.sh must rely solely on the verified runtime package. */
function pathWithoutNode() {
  return (process.env.PATH || "")
    .split(path.delimiter)
    .filter((dir) => dir && !dir.includes("node"))
    .join(path.delimiter);
}

test("M3 clean architecture: thin bootstrap, unattended install, and Onboarding appRoot promotion", async (t) => {
  if (process.platform === "win32") return;
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "penguin-m3-clean-"));
  t.after(() => fs.rm(work, { recursive: true, force: true }));

  const fixture = await createReleaseFixture(work, { lightweightServer: true });
  const packOut = path.join(work, "packed");
  const { scriptPath, installerPath } = await packInstaller({
    outDir: packOut,
    manifestPath: fixture.manifestPath,
  });

  await t.test(
    "installer.mjs is minimal and does not bundle Onboarding UI or es-module-lexer",
    async () => {
      const text = await fs.readFile(installerPath, "utf8");
      assert.ok(!text.includes("__SETUP_NONCE__"), "installer.mjs must not bundle setup.html");
      assert.ok(
        !text.includes("/api/onboarding/"),
        "installer.mjs must not bundle onboarding routes",
      );
      assert.ok(!text.includes("es-module-lexer"), "installer.mjs must not bundle es-module-lexer");
    },
  );

  await t.test(
    "unattended install.sh --manifest works with no system Node and reuses blob cache",
    async () => {
      const reg = await startRegistry(fixture.blobs);
      t.after(() => reg.close());
      const installDir = path.join(work, "unattended-install");
      const homeDir = path.join(work, "unattended-home");

      const env = {
        ...process.env,
        PATH: pathWithoutNode(),
        PENGUIN_INSTALL_DIR: installDir,
        PENGUIN_HOME: homeDir,
      };
      const { stdout } = await execFileAsync(
        "sh",
        [scriptPath, "--manifest", fixture.manifestPath, "--registry", reg.url, "--no-modify-path"],
        { env },
      );
      assert.match(stdout, /PenguinHarness 0\.2\.23 installed/);
      assert.ok(await fs.stat(path.join(installDir, "lib/dist/server.js")));
      assert.ok(await fs.stat(path.join(installDir, "lib/.install-identity.json")));
      assert.ok(await fs.stat(path.join(homeDir, "hmr/harness.json")));
      const firstDownloads = reg.hits.get(fixture.setting.blobKey);
      assert.equal(firstDownloads, 1);

      // Second unattended install reuses verified blob cache (zero network downloads for setting).
      await execFileAsync(
        "sh",
        [scriptPath, "--manifest", fixture.manifestPath, "--registry", reg.url, "--no-modify-path"],
        { env },
      );
      assert.equal(reg.hits.get(fixture.setting.blobKey), 1, "warm install must reuse blob cache");
    },
  );

  await t.test(
    "fresh --start boots Onboarding appRoot in-process, retries 503, and promotes on same PID & port",
    async () => {
      let failSetting = true;
      const reg = await startRegistry(fixture.blobs, {
        onBlob(key, _req, res) {
          if (key === fixture.setting.blobKey && failSetting) {
            res.writeHead(503).end("setting unavailable");
            return true;
          }
          return false;
        },
      });
      t.after(() => reg.close());

      const installDir = path.join(work, "onboard-install");
      const homeDir = path.join(work, "onboard-home");
      const child = spawn(
        "sh",
        [
          scriptPath,
          "--manifest",
          fixture.manifestPath,
          "--registry",
          reg.url,
          "--no-modify-path",
          "--start",
        ],
        {
          env: {
            ...process.env,
            PATH: pathWithoutNode(),
            PENGUIN_INSTALL_DIR: installDir,
            PENGUIN_HOME: homeDir,
            PORT: "0",
            HOST: "127.0.0.1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      child.stdout.on("data", (d) => (output += d.toString()));
      child.stderr.on("data", (d) => (output += d.toString()));
      t.after(() => {
        child.kill("SIGTERM");
      });

      const waitForOutput = async (re, timeoutMs = 20_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const m = re.exec(output);
          if (m) return m;
          if (child.exitCode !== null)
            throw new Error(`installer exited early (${child.exitCode}):\n${output}`);
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`timed out waiting for ${re}:\n${output}`);
      };

      // 1. Onboarding link appears immediately after runtime + host (before setting succeeds!)
      const linkMatch = await waitForOutput(
        /Onboarding: (http:\/\/localhost:(\d+)\/setup#token=([A-Za-z0-9_-]+))/,
      );
      const port = Number(linkMatch[2]);
      const token = linkMatch[3];
      const base = `http://localhost:${port}`;

      // 2. Onboarding serves its own UI HTML with a fresh CSP nonce.
      const pageRes = await fetch(`${base}/setup`);
      assert.equal(pageRes.status, 200);
      const html = await pageRes.text();
      assert.ok(html.includes("Install Penguin Harness"));
      assert.ok(!html.includes("__SETUP_NONCE__"));

      // 3. Status reaches error on 503 Setting, and Retry recovers in-process.
      let status;
      for (let i = 0; i < 60; i++) {
        const r = await fetch(`${base}/api/onboarding/status`, {
          headers: { "x-penguin-bootstrap-token": token },
        });
        assert.equal(r.status, 200);
        status = await r.json();
        if (status.phase === "error") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(status.phase, "error");
      assert.equal(status.name, fixture.setting.name);

      // 4. Unblock setting and click Retry -> Server finishes staging, activates Home, and promotes!
      failSetting = false;
      const retryRes = await fetch(`${base}/api/onboarding/retry`, {
        method: "POST",
        headers: { "x-penguin-bootstrap-token": token },
      });
      assert.equal(retryRes.status, 202);

      const readyMatch = await waitForOutput(/HARNESS_READY port=(\d+) pid=(\d+)/);
      assert.equal(Number(readyMatch[1]), port, "promoted Harness must keep the exact same port");
      const promotedPid = Number(readyMatch[2]);

      const stateRes = await fetch(`${base}/api/test/state`);
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.pid, promotedPid);
      assert.equal(state.port, port);
      assert.equal(state.hasActivation, true);

      // 5. While this Server owns Home, an unattended reinstall refuses cleanly without touching Home.
      const busyRun = await execFileAsync(
        "sh",
        [scriptPath, "--manifest", fixture.manifestPath, "--registry", reg.url, "--no-modify-path"],
        {
          env: {
            ...process.env,
            PATH: pathWithoutNode(),
            PENGUIN_INSTALL_DIR: installDir,
            PENGUIN_HOME: homeDir,
          },
        },
      ).then(
        () => ({ ok: true, stderr: "" }),
        (err) => ({ ok: false, stderr: String(err.stderr || err.message) }),
      );
      assert.equal(busyRun.ok, false);
      assert.match(busyRun.stderr, /in use by a live PenguinHarness server/i);
    },
  );

  await t.test("tampered blob bytes are rejected and never poison the cache", async () => {
    const badBlobs = new Map(fixture.blobs);
    badBlobs.set(fixture.setting.blobKey, Buffer.from("tampered-bytes"));
    const reg = await startRegistry(badBlobs);
    t.after(() => reg.close());
    const installDir = path.join(work, "bad-blob-install");
    const homeDir = path.join(work, "bad-blob-home");

    const res = await execFileAsync(
      "sh",
      [scriptPath, "--manifest", fixture.manifestPath, "--registry", reg.url, "--no-modify-path"],
      {
        env: {
          ...process.env,
          PATH: pathWithoutNode(),
          PENGUIN_INSTALL_DIR: installDir,
          PENGUIN_HOME: homeDir,
        },
      },
    ).then(
      () => ({ ok: true, stderr: "" }),
      (err) => ({ ok: false, stderr: String(err.stderr || err.message) }),
    );
    assert.equal(res.ok, false);
    assert.match(res.stderr, /SHA-512 mismatch/);
    const cached = path.join(installDir, ".cache/blobs", `sha512-${fixture.setting.blobKey}.tgz`);
    await assert.rejects(fs.stat(cached), { code: "ENOENT" });
  });
});
