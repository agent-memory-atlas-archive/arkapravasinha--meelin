/**
 * Workspace registry: every repo you use Myelin in. Each workspace keeps its own brain (.myelin/brain.db),
 * board, jobs and config; the global layer (~/.config/myelin) holds shared config, the global brain and secrets.
 * One `myelin serve` can show and switch between all of them; `myelin serve --all` runs their jobs too.
 */
import { existsSync, readFileSync, writeFileSync, statSync, renameSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { globalDir, loadCtx, type Ctx } from "./config";
import { brainPath, openDb, closeDb } from "./db";

export interface Workspace { id: string; root: string; name: string; addedAt: number; lastUsed: number }

const file = () => join(globalDir(), "workspaces.json");
export const workspaceId = (root: string) => Bun.hash(resolve(root)).toString(36);

function read(): Workspace[] { try { return existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : []; } catch { return []; } }
function write(ws: Workspace[]) { writeFileSync(file(), JSON.stringify(ws, null, 2), { mode: 0o600 }); }

export function registerWorkspace(root: string, name?: string): Workspace {
  const r = resolve(root), ws = read(), now = Date.now();
  let w = ws.find((x) => x.root === r);
  if (w) { if (now - w.lastUsed > 60_000 || name) { w.lastUsed = now; if (name) w.name = name; write(ws); } return w; }
  w = { id: workspaceId(r), root: r, name: name ?? basename(r), addedAt: now, lastUsed: now };
  ws.push(w); write(ws);
  return w;
}
export function removeWorkspace(rootOrId: string) {
  write(read().filter((w) => w.id !== rootOrId && w.root !== resolve(rootOrId) && w.name !== rootOrId));
}
export function listWorkspaces(): (Workspace & { missing: boolean })[] {
  return read().map((w) => ({ ...w, missing: !existsSync(w.root) })).sort((a, b) => b.lastUsed - a.lastUsed);
}
export function findWorkspace(key: string): Workspace | undefined {
  const ws = read();
  return ws.find((w) => w.id === key) ?? ws.find((w) => w.name === key) ?? ws.find((w) => w.root === resolve(key));
}

/** Contexts for a multi-workspace server: only registered workspaces can be addressed (no arbitrary paths). */
export class WorkspaceSet {
  private ctxs = new Map<string, Ctx>();
  constructor(public home: Ctx) { this.ctxs.set(workspaceId(home.root), home); registerWorkspace(home.root); }
  get(id?: string | null): Ctx {
    if (!id) return this.home;
    const hit = this.ctxs.get(id);
    if (hit) return hit;
    const w = read().find((x) => x.id === id);
    if (!w || !existsSync(w.root) || !statSync(w.root).isDirectory()) throw new Error("unknown workspace");
    const ctx = loadCtx(w.root);
    this.ctxs.set(id, ctx);
    return ctx;
  }
  all(): Ctx[] { return listWorkspaces().filter((w) => !w.missing).map((w) => this.get(w.id)); }
}

/* ------------------------------------------------------------------ brain placement & connections */
/**
 * Move this workspace's brain between the repo (.myelin/brain.db) and the Myelin home. Copies with VACUUM INTO
 * (consistent even mid-write), keeps the old file as brain.db.moved-<ts> so nothing is lost, then records brain.home.
 */
export async function moveBrain(ctx: Ctx, to: "workspace" | "global"): Promise<{ from: string; to: string; moved: boolean }> {
  const { saveConfig } = await import("./configapi");
  const from = brainPath(ctx);
  const next = structuredClone(ctx.config); next.brain = { ...next.brain, home: to };
  const target = brainPath({ ...ctx, config: next });
  if (from === target) return { from, to: target, moved: false };
  if (existsSync(target)) throw new Error(`a brain already exists at ${target}; move it away first`);
  if (existsSync(from)) {
    openDb(ctx).exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    closeDb(from);
    renameSync(from, `${from}.moved-${Date.now()}`);
    for (const x of ["-wal", "-shm"]) rmSync(from + x, { force: true });
  }
  saveConfig(ctx, next, "cli", true, "workspace");
  return { from, to: target, moved: true };
}

/** Add/remove a brain connection. Workspace scope needs a trusted workspace (untrusted repos cannot connect brains). */
export async function setBrainConnection(ctx: Ctx, name: string, on: boolean, scope: "workspace" | "global" = "workspace") {
  const { saveConfig, scopeEffective } = await import("./configapi");
  if (!name.startsWith("@") && name !== "global" && !findWorkspace(name)) throw new Error(`unknown workspace "${name}" (see: myelin workspace list) — shared brains start with @`);
  const cur = structuredClone(scopeEffective(ctx, scope));
  const list = new Set(cur.brain?.connect ?? []);
  if (on) list.add(name); else list.delete(name);
  cur.brain = { ...cur.brain, connect: [...list] };
  const r = saveConfig(ctx, cur, "cli", true, scope);
  return { connect: [...list], ignored: (r as any).ignored as string[] | undefined };
}
