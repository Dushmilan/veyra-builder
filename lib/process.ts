import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

/**
 * Managed preview child processes (Task 6).
 *
 * The publish flow starts one API proc (`releases/<v>/api`) and one web
 * proc (`next start -p <webPort>`) per version on freshly scanned free
 * ports, polls `/api/v1/readyz`, and only then flips the route — so the
 * previous version keeps serving until the new one is proven healthy.
 */

/** Minimal handle the publisher needs: stop the child. */
export interface Stoppable {
  stop: () => Promise<void> | void;
}

export interface PreviewProc extends Stoppable {
  /** Stop the process (SIGTERM, then SIGKILL on timeout). */
  stop: () => Promise<void>;
  /** True while the underlying child is believed alive. */
  readonly alive: boolean;
}

class ChildPreviewProc implements PreviewProc {
  private child: ChildProcess | null;
  private _alive = true;

  constructor(child: ChildProcess) {
    this.child = child;
    child.on("exit", () => {
      this._alive = false;
    });
  }

  get alive(): boolean {
    return this._alive && this.child?.exitCode === null;
  }

  async stop(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this._alive = false;
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone; the close handler below still resolves.
        }
      }, 5000);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    this._alive = false;
  }
}

export interface SpawnPreviewOptions {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Start a detached-from-stdio preview child (stdio ignored, never inherited). */
export function spawnPreviewProc(opts: SpawnPreviewOptions): PreviewProc {
  const child = spawn(opts.cmd, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: "ignore",
  });
  return new ChildPreviewProc(child);
}

export interface WaitReadyOptions {
  /** Total budget before giving up (default 60s). */
  timeoutMs?: number;
  /** Delay between polls (default 500ms). */
  intervalMs?: number;
  /** Injectable fetch (tests stub readyz without a server). */
  fetchFn?: (url: string) => Promise<{ ok: boolean; status: number }>;
}

const DEFAULT_READY_TIMEOUT_MS = 60_000;
const DEFAULT_READY_INTERVAL_MS = 500;

/**
 * Poll `url` (the VEYRA `/api/v1/readyz`: PG + Redis + clean migrations)
 * until it answers 2xx. Throws on timeout — the caller must NOT flip the
 * route and must stop the just-started procs instead.
 */
export async function waitForReadyz(url: string, opts: WaitReadyOptions = {}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_READY_INTERVAL_MS;
  const fetchFn =
    opts.fetchFn ??
    (async (u: string) => {
      const res = await fetch(u, { signal: AbortSignal.timeout(5000) });
      return { ok: res.ok, status: res.status };
    });
  const deadline = Date.now() + timeoutMs;
  let lastStatus = -1;
  for (;;) {
    try {
      const res = await fetchFn(url);
      if (res.ok) return;
      lastStatus = res.status;
    } catch {
      lastStatus = -1; // not listening yet — keep polling
    }
    if (Date.now() >= deadline) {
      throw new Error(`readyz ${url} not healthy within ${timeoutMs}ms (last status ${lastStatus})`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** True when nothing on localhost is listening on `port`. */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

/**
 * Scan upward from `from` for the first free port. Bounded so a wedged
 * machine fails fast instead of scanning forever.
 */
export async function findFreePort(
  from: number,
  isFree: (port: number) => Promise<boolean> = isPortFree
): Promise<number> {
  for (let port = from; port < from + 10_000; port++) {
    if (await isFree(port)) return port;
  }
  throw new Error(`no free port found from ${from}`);
}
