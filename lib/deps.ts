import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { dataDir } from "./git";

/**
 * Phase 1.3a shared frontend dependencies.
 *
 * Every org worktree previously needed its own `frontend/node_modules`
 * (fresh orgs that never ran an agent had none, so `next build` failed in
 * `buildRelease`). Validation installed deps in a throwaway checkout on
 * every run. Instead: install once per lockfile content into
 * `data/deps/<hash>/node_modules` (immutable, content-addressed) and
 * hardlink-clone it into each `<frontend>/node_modules` (`cp -al`: a real
 * directory sharing inodes — a symlink is rejected by Turbopack's
 * workspace-root hermeticity, see `cloneSharedTree`).
 *
 * Two builders racing the same hash serialize on a mkdir-based lock with
 * stale-break; the loser reuses the winner's install (stamp file).
 */

/** Resolve either a worktree root or its frontend dir to the frontend dir. */
export function frontendDirFor(repoRootOrFrontend: string): string {
  return basename(repoRootOrFrontend) === "frontend"
    ? repoRootOrFrontend
    : join(repoRootOrFrontend, "frontend");
}

/**
 * Content hash of the frontend's dependency manifests: sha256 of
 * `package-lock.json` (falling back to `package.json` when there is no
 * lockfile), 12 hex chars. Same code → same dir, forever reusable.
 */
export function lockfileHash(frontendDir: string): string {
  const lockfile = join(frontendDir, "package-lock.json");
  const shrinkwrap = join(frontendDir, "npm-shrinkwrap.json");
  const manifest = join(frontendDir, "package.json");
  const source = existsSync(lockfile)
    ? lockfile
    : existsSync(shrinkwrap)
      ? shrinkwrap
      : manifest;
  if (!existsSync(source)) {
    throw new Error(`no package.json in ${frontendDir}: cannot hash frontend dependencies`);
  }
  return createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 12);
}

/** Root holding one immutable install per lockfile hash. */
export function depsRoot(): string {
  return join(dataDir(), "deps");
}

/** Install dir for one hash: `data/deps/<hash>/` (node_modules inside). */
export function sharedDepsDirFor(hash: string): string {
  if (!/^[0-9a-f]{12}$/.test(hash)) {
    throw new Error(`invalid deps hash ${JSON.stringify(hash)}`);
  }
  return join(depsRoot(), hash);
}

/** Directory holding the mkdir-based install lock for one hash. */
function installLockDir(hash: string): string {
  return join(depsRoot(), `${hash}.lock`);
}

const INSTALL_LOCK_STALE_MS = 10 * 60_000;

/**
 * Run `fn` under an exclusive mkdir-based lock for `hash`. A crashed
 * holder (stale pid record) is broken; concurrent installers spin briefly
 * then proceed serially. Sync (matches installFrontendDeps style — the
 * npm install itself blocks anyway).
 */
function withInstallLock<T>(hash: string, fn: () => T): T {
  const lock = installLockDir(hash);
  mkdirSync(depsRoot(), { recursive: true });
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      try {
        const pidRaw = readFileSync(join(lock, "pid"), "utf8").trim();
        const at = Number(pidRaw.split(":")[1] ?? 0);
        if (Date.now() - at > INSTALL_LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        // No pid file yet (racer just created the dir) — treat as live.
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for shared-deps install lock: ${lock}`);
      }
      const end = Date.now() + 100;
      while (Date.now() < end) {
        // spin
      }
    }
  }
  try {
    writeFileSync(join(lock, "pid"), `${process.pid}:${Date.now()}`, "utf8");
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Populate `linkPath` as a real directory hardlinked to the shared store
 * (`cp -al`: one inode set, ~no extra disk, seconds for 340 packages).
 *
 * This MUST be a real directory, not a symlink: Next 16 builds and serves
 * with Turbopack, which refuses to resolve anything outside the workspace
 * root ("files outside of the workspace root are not compiled" /
 * "Could not find the Next.js package") — verified empirically for both a
 * top-level `node_modules` symlink and per-package symlinks. A hardlink
 * clone is indistinguishable from a normal install to every consumer.
 *
 * The store is immutable per lockfile hash, and no npm process ever runs
 * in the clone afterward, so in-place writes (which would travel the
 * hardlink into the store) do not occur in practice.
 */
export function cloneSharedTree(target: string, linkPath: string): void {
  rmSync(linkPath, { recursive: true, force: true });
  mkdirSync(linkPath, { recursive: true });
  try {
    execFileSync("cp", ["-al", `${target}/.`, `${linkPath}/`], { timeout: 5 * 60_000 });
  } catch {
    // Cross-device or missing cp: fall back to a full copy — slow but correct.
    execFileSync("cp", ["-a", `${target}/.`, `${linkPath}/`], { timeout: 10 * 60_000 });
  }
}

export interface SharedDeps {
  /** Content hash of the installed manifests. */
  hash: string;
  /** Absolute path of the shared install dir (`data/deps/<hash>/`). */
  dir: string;
  /** Absolute path of the shared `node_modules`. */
  nodeModules: string;
  /** True when the install was reused (stamp hit), false when just built. */
  hit: boolean;
}

/**
 * Ensure the shared install for the frontend's lockfile exists, then
 * hardlink-clone it into `<frontend>/node_modules`. Returns null when there is no frontend
 * package (fixture checkouts in unit tests) — a no-op, like the old
 * per-checkout installer.
 *
 * Install path: copy the manifests into `data/deps/.install-<hash>-<pid>/`,
 * `npm ci` (lockfile) or `npm install` (fallback) there with
 * NODE_ENV=development (production pruning would drop the devDependencies
 * the toolchain needs), write the stamp, then rename into place. The
 * rename is the atomic publish — readers never see a half install.
 */
export function ensureSharedDeps(repoRootOrFrontend: string): SharedDeps | null {
  const frontend = frontendDirFor(repoRootOrFrontend);
  if (!existsSync(join(frontend, "package.json"))) return null;
  const hash = lockfileHash(frontend);
  const dir = sharedDepsDirFor(hash);
  const nodeModules = join(dir, "node_modules");
  const stamp = join(dir, ".installed");

  const stampMatches = (): boolean => {
    try {
      return readFileSync(stamp, "utf8").trim() === hash;
    } catch {
      return false;
    }
  };
  const link = (hit: boolean): SharedDeps => {
    // The store may have been pruned of its tree but kept its stamp (or
    // npm skipped creating node_modules for a dependency-free manifest) —
    // the clone source must always exist.
    mkdirSync(nodeModules, { recursive: true });
    cloneSharedTree(nodeModules, join(frontend, "node_modules"));
    return { hash, dir, nodeModules, hit };
  };
  if (stampMatches()) return link(true);

  let installed = false;
  withInstallLock(hash, () => {
    // Double-checked: the lock winner may have finished while we waited.
    if (stampMatches()) return;
    const tmp = join(depsRoot(), `.install-${hash}-${process.pid}`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    try {
      copyFileSync(join(frontend, "package.json"), join(tmp, "package.json"));
      const lockfile = join(frontend, "package-lock.json");
      const shrinkwrap = join(frontend, "npm-shrinkwrap.json");
      const hasLock = existsSync(lockfile) || existsSync(shrinkwrap);
      if (existsSync(lockfile)) copyFileSync(lockfile, join(tmp, "package-lock.json"));
      if (existsSync(shrinkwrap)) copyFileSync(shrinkwrap, join(tmp, "npm-shrinkwrap.json"));
      const npmrc = join(frontend, ".npmrc");
      if (existsSync(npmrc)) copyFileSync(npmrc, join(tmp, ".npmrc"));
      // NOTE: cwd=tmp, not `--prefix`: --prefix resolves the project root
      // from the caller cwd and installs a partial tree (see the old
      // installFrontendDeps note).
      const args = hasLock ? ["ci", "--no-audit", "--no-fund"] : ["install", "--no-audit", "--no-fund"];
      try {
        execFileSync("npm", args, {
          cwd: tmp,
          encoding: "utf8",
          env: { ...process.env, NODE_ENV: "development", GIT_TERMINAL_PROMPT: "0" },
          timeout: 10 * 60_000,
        });
      } catch (err) {
        throw new Error(`cannot install shared frontend dependencies: ${(err as Error).message}`);
      }
      writeFileSync(join(tmp, ".installed"), `${hash}\n`, "utf8");
      mkdirSync(join(tmp, "node_modules"), { recursive: true });
      installed = true;
      try {
        // Atomic publish. renameSync cannot overwrite a non-empty dir, so
        // a lock-race loser lands here and reuses the winner's tree.
        renameSync(tmp, dir);
      } catch (err) {
        if (stampMatches()) {
          rmSync(tmp, { recursive: true, force: true });
          installed = false;
          return;
        }
        throw err;
      }
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
  });
  return link(!installed);
}
