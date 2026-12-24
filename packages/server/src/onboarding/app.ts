/**
 * Onboarding as the first `appRoot` inside Server.
 * Mounted on the already-bound `#2239` `BoundServer` + `HmrHost` when started with `--onboard`.
 * Owns its own UI (`./setup.html`) and runs Host's `completeRelease` in-process (zero IPC).
 */
import { randomBytes, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { HMR_PROBE_PATH, probeEndpoint } from "@prismshadow/penguin-hmr";
import { layCarriedStore } from "@prismshadow/penguin-library-machine/carried-store";
import type { ProductShutdownBridge } from "../boot.js";
import type { BoundServer } from "../hmr/listener.js";
import type { ServerHmrHost } from "../hmr/platform.js";
import { isPristineEmptyHome, updateBinLink } from "../install/commit.js";
import {
  ensureVerifiedBlob,
  lstatOrNull,
  readManifestBytes,
  validateRegistryBase,
} from "../install/download.js";
import { parseManifest } from "../install/manifest.js";
import { completeRelease } from "../install/stage.js";
import setupHtml from "./setup.html";

const starting503 = () =>
  new Response("starting\n", {
    status: 503,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "1",
    },
  });

export async function runOnboardingApp(
  server: BoundServer,
  host: ServerHmrHost,
  root: string,
  signals: ProductShutdownBridge,
  env = process.env,
): Promise<void> {
  if (!(await isPristineEmptyHome(root, true)))
    throw new Error("Onboarding requires an unused Home.");
  const manifest = env.PENGUIN_INSTALL_MANIFEST;
  const registryRaw = env.PENGUIN_INSTALL_REGISTRY;
  const installDir = env.PENGUIN_INSTALL_DIR ? path.resolve(env.PENGUIN_INSTALL_DIR) : "";
  const cacheDir = env.PENGUIN_INSTALL_CACHE ? path.resolve(env.PENGUIN_INSTALL_CACHE) : "";
  const journalDir = env.PENGUIN_INSTALL_JOURNAL
    ? path.resolve(env.PENGUIN_INSTALL_JOURNAL)
    : undefined;
  if (!manifest || !registryRaw || !installDir || !cacheDir) {
    throw new Error("Onboarding requires PENGUIN_INSTALL_{MANIFEST,REGISTRY,DIR,CACHE}.");
  }
  const registry = validateRegistryBase(registryRaw);
  const release = parseManifest(await readManifestBytes(manifest), {
    expectedTarget: `${process.platform}-${process.arch}`,
  });
  const rtVer = env.PENGUIN_INSTALL_RUNTIME_VERSION;
  const rtInt = env.PENGUIN_INSTALL_RUNTIME_INTEGRITY;
  if (
    rtVer &&
    rtInt &&
    (release.runtime.version !== rtVer || release.runtime.integrity !== rtInt)
  ) {
    throw new Error("manifest runtime does not match bootstrap runtime pin");
  }

  const token = randomBytes(32).toString("base64url");
  const authority = `localhost:${server.port}`;
  const status = {
    phase: "installing" as "installing" | "error" | "booting",
    fetched: 2,
    total: release.nonRuntime.length + 1,
    name: "",
    registry,
    homePath: root,
  };

  let retryResolve: (() => void) | null = null;
  const shutdownAbort = new AbortController();
  const stopCheck = setInterval(() => {
    if (signals.isShuttingDown()) shutdownAbort.abort();
  }, 100);
  stopCheck.unref();

  const waitForRetry = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (shutdownAbort.signal.aborted) return reject(new Error("Onboarding interrupted."));
      const onAbort = () => {
        retryResolve = null;
        reject(new Error("Onboarding interrupted."));
      };
      shutdownAbort.signal.addEventListener("abort", onAbort, { once: true });
      retryResolve = () => {
        shutdownAbort.signal.removeEventListener("abort", onAbort);
        retryResolve = null;
        resolve();
      };
    });

  server.serve({
    httpOnly: true,
    fetch(request, reqEnv) {
      const { pathname } = new URL(request.url);
      const ip = reqEnv.incoming.socket.remoteAddress;
      if (!(ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1")) return starting503();
      if (request.headers.get("host") !== authority) return new Response(null, { status: 403 });
      const origin = request.headers.get("origin");
      if (origin && origin !== `http://${authority}`) return new Response(null, { status: 403 });
      if (request.method === "GET" && (pathname === "/" || pathname === "/setup")) {
        return new Response(
          setupHtml.replaceAll("__SETUP_NONCE__", randomBytes(18).toString("base64")),
          {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "x-frame-options": "DENY",
              "referrer-policy": "no-referrer",
            },
          },
        );
      }
      if (!pathname.startsWith("/api/hmr/") && !pathname.startsWith("/api/onboarding/")) {
        return starting503();
      }
      if (request.headers.get("x-penguin-bootstrap-token") !== token) {
        return new Response(null, { status: 401 });
      }
      if (pathname === HMR_PROBE_PATH && request.method === "POST") {
        return probeEndpoint(host, request);
      }
      if (pathname === "/api/onboarding/status" && request.method === "GET") {
        return Response.json(status, { headers: { "cache-control": "no-store" } });
      }
      if (
        pathname === "/api/onboarding/retry" &&
        request.method === "POST" &&
        status.phase === "error" &&
        retryResolve !== null
      ) {
        status.phase = "installing";
        retryResolve();
        return new Response(null, { status: 202 });
      }
      return new Response(null, { status: 403 });
    },
  });

  console.log(`Onboarding: http://${authority}/setup#token=${token}`);

  try {
    await completeRelease(installDir, release, registry, cacheDir, {
      async fetchItem(item, fetchedSoFar) {
        shutdownAbort.signal.throwIfAborted();
        status.name = item.name;
        status.fetched = fetchedSoFar;
        for (;;) {
          try {
            return await ensureVerifiedBlob(item, registry, cacheDir, shutdownAbort.signal);
          } catch (error) {
            if (shutdownAbort.signal.aborted || signals.isShuttingDown()) throw error;
            console.error(`Download failed: ${item.name}. Retry from Onboarding.`);
            status.phase = "error";
            await waitForRetry();
          }
        }
      },
    });
    status.phase = "booting";
    status.fetched = status.total;
    status.name = "";

    const carried = path.join(installDir, "lib", "dist", "hmr");
    const commitMarker = journalDir ? path.join(journalDir, ".committed") : undefined;
    if (await lstatOrNull(carried)) {
      await layCarriedStore(carried, path.join(path.resolve(root), "hmr"), {
        activation: randomUUID(),
      });
    }
    if (commitMarker) {
      await fsp.writeFile(commitMarker, "1\n", { flag: "wx", flush: true }).catch(() => {});
    }
    if (journalDir) await fsp.rm(journalDir, { recursive: true, force: true }).catch(() => {});
    await updateBinLink(installDir, env.PENGUIN_INSTALL_BIN_LINK || undefined);
    console.log(`PenguinHarness ${release.version} installed to ${installDir}`);
  } finally {
    clearInterval(stopCheck);
  }
}
