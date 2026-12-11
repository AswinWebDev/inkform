import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { env, ROOT } from "../env.ts";

const RESPONSE_PREFIX = "@@SKETCHBOOK@@";
const WORKER_SCRIPT = path.join(ROOT, "blender", "worker.py");

export interface BlenderResponse {
  id: string;
  ok: boolean;
  error?: string;
  trace?: string;
  ms?: number;
  [key: string]: unknown;
}

interface Pending {
  resolve: (r: BlenderResponse) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

let nextId = 1;

class BlenderWorker {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private pending = new Map<string, Pending>();
  private readyResolve: (() => void) | null = null;
  ready: Promise<void> = Promise.resolve();
  busy = false;
  version = "";
  private stderrTail: string[] = [];

  constructor(readonly index: number) {
    this.start();
  }

  private start() {
    this.buffer = "";
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      const timer = setTimeout(() => reject(new Error("Blender worker did not start within 60s")), 60_000);
      this.ready.finally(() => clearTimeout(timer)).catch(() => {});
    });
    this.ready.catch(() => {});
    const proc = spawn(
      env.blenderPath,
      ["-b", "--factory-startup", "-noaudio", "--python-exit-code", "1", "--python", WORKER_SCRIPT],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PYTHONUNBUFFERED: "1" } },
    );
    this.proc = proc;
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => this.onData(chunk));
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      this.stderrTail.push(chunk);
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    proc.on("exit", (code, signal) => {
      const err = new Error(
        `Blender worker ${this.index} exited (code ${code}, signal ${signal}). ${this.stderrTail.join("").slice(-800)}`,
      );
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      this.proc = null;
      this.busy = false;
      if (!shuttingDown) {
        setTimeout(() => this.start(), 500);
      }
    });
    proc.on("error", (err) => {
      console.error(`[blender ${this.index}] failed to spawn ${env.blenderPath}:`, err.message);
    });
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      const at = line.indexOf(RESPONSE_PREFIX);
      if (at < 0) continue;
      let msg: BlenderResponse & { ready?: boolean; blender?: string };
      try {
        msg = JSON.parse(line.slice(at + RESPONSE_PREFIX.length));
      } catch {
        continue;
      }
      if (msg.ready) {
        this.version = msg.blender ?? "";
        this.readyResolve?.();
        continue;
      }
      const p = this.pending.get(String(msg.id));
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(String(msg.id));
        p.resolve(msg);
      }
    }
  }

  async send(cmd: Record<string, unknown>, timeoutMs: number): Promise<BlenderResponse> {
    await this.ready;
    const proc = this.proc;
    if (!proc) throw new Error("Blender worker is restarting");
    const id = String(nextId++);
    return new Promise<BlenderResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Blender command ${String(cmd.cmd)} timed out after ${timeoutMs} ms`));
        // A stuck Blender can't be trusted with the next job: restart it.
        proc.kill("SIGKILL");
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
    });
  }

  kill() {
    this.proc?.kill("SIGKILL");
  }
}

let shuttingDown = false;

export class BlenderPool {
  private workers: BlenderWorker[] = [];
  private queue: Array<() => void> = [];

  constructor(size: number) {
    for (let i = 0; i < Math.max(1, size); i++) this.workers.push(new BlenderWorker(i));
  }

  async ready(): Promise<string> {
    await Promise.all(this.workers.map((w) => w.ready));
    return this.workers[0]?.version ?? "";
  }

  private acquire(): Promise<BlenderWorker> {
    const idle = this.workers.find((w) => !w.busy);
    if (idle) {
      idle.busy = true;
      return Promise.resolve(idle);
    }
    return new Promise((resolve) => {
      this.queue.push(() => {
        const w = this.workers.find((x) => !x.busy)!;
        w.busy = true;
        resolve(w);
      });
    });
  }

  private release(w: BlenderWorker) {
    w.busy = false;
    const next = this.queue.shift();
    if (next) next();
  }

  /** Runs one command on the next free worker. Throws if Blender reports an error. */
  async run<T extends BlenderResponse = BlenderResponse>(
    cmd: Record<string, unknown>,
    timeoutMs = 60_000,
  ): Promise<T> {
    const w = await this.acquire();
    try {
      const res = await w.send(cmd, timeoutMs);
      if (!res.ok) {
        const err = new Error(`Blender: ${res.error ?? "unknown error"}`);
        (err as Error & { trace?: string }).trace = res.trace;
        throw err;
      }
      return res as T;
    } finally {
      this.release(w);
    }
  }

  shutdown() {
    shuttingDown = true;
    for (const w of this.workers) w.kill();
  }
}

let pool: BlenderPool | null = null;

export function blender(): BlenderPool {
  if (!pool) pool = new BlenderPool(env.blenderWorkers);
  return pool;
}

export function shutdownBlender() {
  pool?.shutdown();
  pool = null;
}
