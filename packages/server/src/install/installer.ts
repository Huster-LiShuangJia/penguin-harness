/** First process run by the verified runtime. No application, CLI or listener runs here. */
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync } from "node:fs";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { superviseServer } from "@prismshadow/penguin-core/runtime-env";
import { lstatOrNull, assertPhysicallyDisjoint } from "./download.js";
import { stageRelease, prepareHost, SERVER_DIST, SERVER_ENTRY } from "./stage.js";
import page from "./setup.html";

export { stageRelease };

function serve(dir: string, onboarding = false): ChildProcess {
  const entry = path.join(dir, SERVER_ENTRY);
  const cli = path.join(dir, "lib/dist/penguin.js");
  return fork(entry, onboarding ? ["--onboarding"] : [], {
    execPath: path.join(dir, "node/bin/node"),
    execArgv: [],
    env: {
      ...process.env,
      PENGUIN_SUPERVISED: "1",
      PENGUIN_WEB_DIST: process.env.PENGUIN_WEB_DIST || path.join(dir, "web"),
      PENGUIN_CLI_ENTRY: existsSync(cli) ? cli : "",
    },
  });
}

// The shell execs us while it still owns the lock, so no second installer can
// sweep the verified module before Node has loaded it.
async function releaseInstaller(dir: string, lock: string) {
  const tmp = path.dirname(fileURLToPath(import.meta.url));
  try {
    if (path.dirname(tmp) === path.resolve(dir) && path.basename(tmp).startsWith(".install."))
      await fs.rm(tmp, { recursive: true, force: true });
  } finally {
    if (lock === "flock") closeSync(9);
    if (lock === "dir") {
      const owner = path.join(dir, ".installer.lock.d");
      if ((await fs.readFile(path.join(owner, "pid"), "utf8")).trim() === String(process.pid))
        await fs.rm(owner, { recursive: true, force: true });
    }
  }
}

// This path only creates new directories. Replacement of an existing program still
// uses the installer's stopped-Home swap and the very same journal and receipt.
async function firstLaunch(
  args: Parameters<typeof prepareHost>,
  dest: string,
  home: string,
  link: string,
) {
  const dir = path.resolve(dest);
  const journal = path.join(dir, ".old." + process.pid);
  const dirs = ["node", "lib", "web", "bin"];
  for (const d of dirs) {
    if (await lstatOrNull(path.join(dir, d))) throw new Error("Not a fresh installation");
    await assertPhysicallyDisjoint(home, path.join(dir, d));
  }
  process.env.PENGUIN_HOME = home;
  const { root: seed, release, download, complete } = await prepareHost(...args);
  const verifier = path.join(seed, SERVER_DIST, "carried-image.js");
  if (!(await lstatOrNull(verifier))?.isFile()) throw new Error("Missing carried-image.js");
  await fs.mkdir(journal);
  const log = path.join(journal, ".swap-journal");
  await fs.writeFile(log, dirs.join("\n") + "\n", { flag: "wx" });
  for (const d of ["node", "lib"]) await fs.rename(path.join(seed, d), path.join(dir, d));
  const server = serve(dir, true);
  superviseServer((restarting) => (restarting ? serve(dir) : server));
  const stop = new AbortController();
  server.once("exit", () => stop.abort());
  const { signal } = stop;
  const wait = async (event: "ready" | "retry" | "activated") => {
    // Only initial contact is bounded. A network retry waits for the user.
    const deadline =
      event === "ready" ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : signal;
    const [value] = await once(server, "message", { signal: deadline });
    if (value !== event) throw new Error("Unexpected first-launch response");
  };
  try {
    const activation = randomUUID();
    server.send({ page, registry: args[1], total: release.nonRuntime.length + 1 });
    await wait("ready");
    await complete(dir, async (item, fetched) => {
      signal.throwIfAborted();
      server.send({ name: item.name, fetched });
      for (;;) {
        try {
          return await download(item, signal);
        } catch (error) {
          signal.throwIfAborted();
          console.error("Download failed: " + item.name + ". Retry from Onboarding.");
          server.send({ phase: "error" });
          await wait("retry");
        }
      }
    });
    if (await lstatOrNull(path.join(seed, "bin")))
      await fs.rename(path.join(seed, "bin"), path.join(dir, "bin"));
    const carried = path.join(dir, "lib/dist/hmr");
    const commitMarker = path.join(journal, ".committed");
    if (await lstatOrNull(carried)) {
      await fs.appendFile(log, "activation=" + activation + "\nhome=" + home + "\n");
      server.send({ phase: "booting", carried, activation, commitMarker });
    } else {
      // A host-only release has no Home record to choose. selectMain already
      // rejected a non-host main without a carried store.
      await fs.writeFile(commitMarker, "1\n", { flag: "wx", flush: true });
      server.send({ phase: "booting" });
    }
    await wait("activated");
    server.disconnect();
    await fs.rm(journal, { recursive: true, force: true });
    if (link && existsSync(path.join(dir, "bin/penguin")))
      try {
        await fs.mkdir(path.dirname(link), { recursive: true });
        await fs.symlink(path.join(dir, "bin/penguin"), link + ".new-" + activation);
        await fs.rename(link + ".new-" + activation, link);
      } catch (error) {
        console.warn("Installed, but could not update " + link + ": " + String(error));
      }
    console.log("PenguinHarness " + release.version + " installed to " + dir);
  } catch (error) {
    if (signal.aborted) {
      process.exitCode ||= 1;
      console.error("Installation interrupted. Run the installer again to resume.");
      return;
    }
    const stopped = once(server, "exit");
    server.kill();
    await stopped;
    if (error instanceof Error && error.name === "AbortError")
      throw new Error("Server did not enter Onboarding. Check the pinned host release.");
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const [file, registry, stage, cache, version, integrity, start, dir, home, lock, link] = args;
  try {
    if (file === "--serve" && args.length === 3) {
      const [, destination, lockKind] = args;
      const root = path.resolve(destination!);
      await releaseInstaller(root, lockKind!);
      superviseServer(() => serve(root));
    } else if (start === "--start" && dir && home && lock && version && integrity) {
      try {
        await firstLaunch(
          [file!, registry!, stage!, cache!, { expectedRuntime: { version, integrity } }],
          dir,
          home,
          link ?? "",
        );
      } finally {
        await releaseInstaller(dir, lock);
      }
    } else {
      if (args.length !== 4 && args.length !== 6)
        throw new Error("usage: installer.mjs MANIFEST REGISTRY STAGE CACHE [VERSION INTEGRITY]");
      const release = await stageRelease(
        file!,
        registry!,
        stage!,
        cache!,
        version && integrity ? { expectedRuntime: { version, integrity } } : undefined,
      );
      console.log(release.hostVersion);
    }
  } catch (error) {
    console.error("error:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
