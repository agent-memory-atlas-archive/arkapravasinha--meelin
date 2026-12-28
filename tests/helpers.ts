import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadCtx, type Ctx } from "../src/config";
// Tests never touch the real user's global config, brain or tokens.
process.env.MYELIN_HOME = mkdtempSync(join(tmpdir(), "myelin-home-"));
import { setChatOverride, type ChatResult, type Msg, type ToolSpec } from "../src/providers";

export function makeRepo(files: Record<string, string>, git = true): string {
  const dir = mkdtempSync(join(tmpdir(), "myelin-test-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  if (git) for (const a of [["init", "-q"], ["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]]) Bun.spawnSync(["git", ...a], { cwd: dir });
  return dir;
}

export function makeCtx(files: Record<string, string> = { "README.md": "# test\n" }, git = true): Ctx {
  const ctx = loadCtx(makeRepo(files, git));
  ctx.config.models = { default: "anthropic/mock", planner: "anthropic/mock", coder: "anthropic/mock", reviewer: "anthropic/mock", reflector: "anthropic/mock" };
  ctx.config.notifications = { desktop: false };
  return ctx;
}

type Step = Partial<ChatResult> | ((msgs: Msg[], tools: ToolSpec[]) => Partial<ChatResult>);

/** Scripted model: each chat() call consumes the next step; JSON-mode calls can be answered by `json`. */
export function scriptModel(steps: Step[], json?: (system: string, user: string) => any) {
  const calls: { msgs: Msg[]; tools: ToolSpec[] }[] = [];
  let i = 0;
  setChatOverride(async (_m, msgs, tools = []) => {
    calls.push({ msgs: structuredClone(msgs), tools });
    const sys = msgs.find((m) => m.role === "system")?.content ?? "";
    if (json && tools.length === 0 && msgs.length === 2) {
      return { text: JSON.stringify(json(sys, msgs[1].content)), toolCalls: [], usage: { in: 10, out: 10 }, stop: "end" };
    }
    const s = steps[Math.min(i++, steps.length - 1)];
    const r = typeof s === "function" ? s(msgs, tools) : s;
    return { text: r.text ?? "", toolCalls: r.toolCalls ?? [], usage: r.usage ?? { in: 100, out: 20 }, stop: r.stop ?? "end" };
  });
  return calls;
}

export const call = (name: string, args: any, id = `c${Math.random().toString(36).slice(2, 7)}`) => ({ id, name, args });
export function resetModel() { setChatOverride(null); }
