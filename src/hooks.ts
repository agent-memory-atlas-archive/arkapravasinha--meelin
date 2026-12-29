/**
 * Your own commands at fixed points of a run. They come from trusted settings only: a cloned repository cannot bring any,
 * and agents cannot write them. Each gets the event as JSON on standard input.
 *   runStart      its output is added to what the agent knows
 *   beforeTool    a failing exit code stops the tool call; the output tells the agent why
 *   afterTool     its output is added to the result the agent sees
 *   beforeFinish  a failing exit code sends the agent back to work with the output (at most 3 times)
 *   runEnd        for notices and logs
 */
import { matches } from "./approvals";
import type { Ctx } from "./config";
import { killTree } from "./platform";
import { shellArgv } from "./tools";

export type HookPoint = "runStart" | "beforeTool" | "afterTool" | "beforeFinish" | "runEnd";
export const HOOK_POINTS: HookPoint[] = ["runStart", "beforeTool", "afterTool", "beforeFinish", "runEnd"];
export interface Hook { run: string; /** Tools it is for, written like a permission rule: "bash:*git commit*", "edit_file:src/**". */ match?: string; timeoutS?: number }

async function one(h: Hook, cwd: string, event: any): Promise<{ ok: boolean; out: string }> {
  const env = { ...process.env, MEELIN_HOOK: event.point } as Record<string, string>;
  let proc: any;
  try { proc = Bun.spawn(shellArgv(h.run), { cwd, env, stdin: new Blob([JSON.stringify(event)]), stdout: "pipe", stderr: "pipe" }); }
  catch (e: any) { return { ok: false, out: `the hook could not start: ${e.message}` }; }
  let late = false;
  const limit = h.timeoutS ?? 60, timer = setTimeout(() => { late = true; killTree(proc.pid); proc.kill(); }, limit * 1000);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { ok: code === 0 && !late, out: late ? `the hook took longer than ${limit} s` : (code === 0 ? out : `${out}\n${err}`).trim().slice(0, 4000) };
}

/** Runs the hooks of one point in order and stops at the first that fails. */
export async function runHooks(ctx: Ctx, point: HookPoint, cwd: string, event: any, tool?: { name: string; args: any }): Promise<{ ok: boolean; out: string; hook?: string }> {
  const outs: string[] = [];
  for (const h of ctx.config.hooks[point] ?? []) {
    if (tool && h.match && !matches(h.match, tool.name, tool.args)) continue;
    const r = await one(h, cwd, { point, cwd, ...event, ...(tool ? { tool: tool.name, args: tool.args } : {}) });
    if (!r.ok) return { ok: false, out: r.out || "(no output)", hook: h.run };
    if (r.out) outs.push(r.out);
  }
  return { ok: true, out: outs.join("\n") };
}
