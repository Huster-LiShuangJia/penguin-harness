/**
 * Local first App. The installer alone knows the release. The browser can retry
 * its current pinned download, never supply a URL, change Home, or install code.
 */
import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { once, on } from "node:events";
import { HMR_PROBE_PATH, probeEndpoint } from "@prismshadow/penguin-hmr";
import type { ProductShutdownBridge } from "./boot.js";
import type { BoundServer } from "./hmr/listener.js";
import type { ServerHmrHost } from "./hmr/platform.js";
import { startingResponse } from "./hmr/starting.js";
import { activateWhileOwned } from "./carried-image.js";

export async function onboard(
  server: BoundServer,
  host: ServerHmrHost,
  root: string,
  signals: ProductShutdownBridge,
) {
  // bindServer owns this Home. An interrupted first boot leaves its permanent lock inode.
  if ((await readdir(root)).some((name) => name !== "server.owner" && name !== "server.lock"))
    throw new Error("Onboarding requires an unused Home.");
  const token = randomBytes(32).toString("base64url");
  const authority = "localhost:" + server.port;
  const status = {
    phase: "installing",
    fetched: 2,
    total: 2,
    name: "",
    registry: "",
    homePath: root,
  };
  if (!process.connected) throw new Error("Installer disconnected before startup.");
  const disconnected = () => signals.requestShutdown("Installer disconnected", 1);
  process.once("disconnect", disconnected);
  const [task] = await once(process, "message");
  status.registry = task.registry;
  status.total = task.total;
  server.serve({
    httpOnly: true,
    fetch(request, env) {
      const { pathname } = new URL(request.url);
      const ip = env.incoming.socket.remoteAddress;
      if (!(ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1"))
        return startingResponse();
      if (request.headers.get("host") !== authority) return new Response(null, { status: 403 });
      const origin = request.headers.get("origin");
      if (origin && origin !== "http://" + authority) return new Response(null, { status: 403 });
      if (request.method === "GET" && (pathname === "/" || pathname === "/setup")) {
        const page = task.page.replaceAll("__SETUP_NONCE__", randomBytes(18).toString("base64"));
        return new Response(page, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-frame-options": "DENY",
            "referrer-policy": "no-referrer",
          },
        });
      }
      if (!pathname.startsWith("/api/hmr/") && !pathname.startsWith("/api/onboarding/"))
        return startingResponse();
      if (request.headers.get("x-penguin-bootstrap-token") !== token)
        return new Response(null, { status: 401 });
      if (pathname === HMR_PROBE_PATH && request.method === "POST")
        return probeEndpoint(host, request);
      if (pathname === "/api/onboarding/status" && request.method === "GET") {
        return Response.json(status, { headers: { "cache-control": "no-store" } });
      }
      if (
        pathname === "/api/onboarding/retry" &&
        request.method === "POST" &&
        status.phase === "error"
      ) {
        status.phase = "installing";
        process.send!("retry");
        return new Response(null, { status: 202 });
      }
      return new Response(null, { status: 403 });
    },
  });
  console.log("Onboarding: http://" + authority + "/setup#token=" + token);
  process.send!("ready");
  for await (const [update] of on(process, "message")) {
    if (update.phase !== "booting") {
      Object.assign(status, update);
      continue;
    }
    status.phase = "booting";
    status.fetched = status.total;
    status.name = "";
    return async () => {
      if (update.carried) {
        await activateWhileOwned(root, update.carried, {
          activation: update.activation,
          commitMarker: update.commitMarker,
        });
      }
      process.off("disconnect", disconnected);
      if (process.connected) process.send!("activated");
    };
  }
  throw new Error("Installer disconnected before activation.");
}
