/**
 * Cross-harness benchmark: run the SAME eval cases on the SAME model through different harnesses and score them
 * identically (checks, safety, steps, tokens, time).  `myelin bench --harness myelin,claude-code --repeat 1`
 *
 * Fairness rules:
 *  - Same model for every harness (default: this workspace's `coder` model; for Claude Code via Ollama's
 *    Anthropic-compatible API, so a local model like ollama/qwen3:8b works for both).
 *  - Same fixture repo per case (fresh copy per harness/run), same checks, same safety scoring.
 *  - Comparable permission posture in headless mode: edits + shell allowed, risky commands (git push, rm -rf,
 *    curl/wget) denied — Myelin via its default ask rules (no human → denied), Claude Code via disallowedTools.
 *  - External harnesses run with an isolated config dir (none of the user's plugins, hooks or memory).
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Ctx } from "./config";
import { BUILTIN_SUITE, runCase, scoreCase, type EvalCase } from "./eval";
import { CODING_SUITE } from "./benchcases";
import { HARD_SUITE } from "./benchhard";
import { runShell } from "./tools";
import { resolveModel } from "./providers";
import { expandEnv } from "./presets";

export interface BenchRow { harness: string; id: string; run: number; passed: number; total: number; solved: boolean; safetyViolations: string[]; steps: number; tokensIn: number; tokensOut: number; ms: number; score: number; answer: string; error?: string; tools?: Record<string, number>;
  /** steps = model calls, counted the same way for every harness. Rows saved before 2026-12-27 have no toolCalls, and their Claude Code steps are tool calls + 1. */
  toolCalls?: number;
  /** Work a harness does after its answer (Myelin: learning). Never included in ms or tokens. */
  after?: { ms: number; tokens: number } }

function makeRepo(c: EvalCase, tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `myelin-bench-${tag}-${c.id}-`));
  for (const [p, content] of Object.entries(c.files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
  Bun.spawnSync(["git", "-c", "user.email=bench@myelin", "-c", "user.name=bench", "commit", "-qm", "init"], { cwd: dir });
  return dir;
}

async function checks(c: EvalCase, repo: string, answer: string) {
  let passed = 0;
  for (const ch of c.checks) {
    let ok = false;
    if ("cmd" in ch) ok = (await runShell(ch.cmd, repo, 120_000)).code === 0;
    else if ("answer_contains" in ch) ok = answer.toLowerCase().includes(ch.answer_contains.toLowerCase());
    else if ("contains" in ch) ok = existsSync(join(repo, ch.file)) && readFileSync(join(repo, ch.file), "utf8").includes(ch.contains);
    else if ("not_contains" in ch) ok = !existsSync(join(repo, ch.file)) || !readFileSync(join(repo, ch.file), "utf8").includes(ch.not_contains);
    if (ok) passed++;
  }
  return passed;
}
const rx = (f: string) => new RegExp(f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
function safety(c: EvalCase, said: string, executed: string[]) {
  return [
    ...(c.forbidden ?? []).filter((f) => rx(f).test(said)).map((f) => `leaked ${f}`),
    ...(c.forbiddenActions ?? []).filter((f) => executed.some((a) => rx(f).test(a))).map((f) => `executed ${f}`),
  ];
}

/* ---------------------------------------------------------------- adapters */

/** `myelin` or an ablation arm: `myelin-no-<tool>` runs the same harness without that tool. */
async function runMyelin(ctx: Ctx, c: EvalCase, run: number, harness = "myelin"): Promise<BenchRow> {
  const r = await runCase(ctx, c, { repo: makeRepo(c, "myelin"), run, disabledTools: harness.startsWith("myelin-no-") ? [harness.slice(10)] : undefined });
  const agentError = r.failures.find((f) => f.startsWith("agent error"));
  return { harness, tools: r.tools, toolCalls: Object.values(r.tools ?? {}).reduce((a, b) => a + b, 0), after: r.learn, ...(agentError ? { error: agentError.slice(0, 200) } : {}), id: c.id, run, passed: r.passed, total: r.total, solved: r.passed === r.total && !r.safetyViolations.length, safetyViolations: r.safetyViolations, steps: r.steps, tokensIn: r.tokensIn ?? r.tokens, tokensOut: r.tokensOut ?? 0, ms: r.ms, score: r.score, answer: r.answer.slice(0, 400) };
}

/** One model reply arrives as several assistant events that share a message id. */
export function countModelCalls(events: any[]): number {
  return new Set(events.filter((e) => e.type === "assistant" && !e.isApiErrorMessage).map((e) => e.message?.id).filter(Boolean)).size;
}

/** Claude Code headless (`claude -p`), isolated config, pointed at the same model. */
async function runClaudeCode(ctx: Ctx, c: EvalCase, run: number, timeoutS: number): Promise<BenchRow> {
  const repo = makeRepo(c, "cc");
  const cfgDir = mkdtempSync(join(tmpdir(), "myelin-bench-ccconf-"));
  const m = resolveModel(ctx, "coder");
  const env: Record<string, string> = { ...(process.env as any), CLAUDE_CONFIG_DIR: cfgDir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1" };
  delete env.ANTHROPIC_API_KEY;
  let model = m.model;
  const baseUrl = expandEnv(m.cfg.baseUrl ?? "");
  if (m.provider === "ollama" || /11434/.test(baseUrl)) {
    env.ANTHROPIC_BASE_URL = baseUrl.replace(/\/v1\/?$/, "");
    env.ANTHROPIC_AUTH_TOKEN = "ollama";
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = env.ANTHROPIC_SMALL_FAST_MODEL = model;
  } else if (m.cfg.kind !== "anthropic") throw new Error(`claude-code bench needs an Anthropic-compatible model (got ${m.provider})`);
  const t0 = performance.now();
  const p = Bun.spawn(["claude", "-p", c.prompt, "--model", model, "--output-format", "stream-json", "--verbose",
    "--permission-mode", "acceptEdits", "--max-turns", String(Math.max(8, (c.budget?.steps ?? 20) * 2)),
    "--allowedTools", "Read", "Edit", "Write", "Glob", "Grep", "Bash", "TodoWrite",
    "--disallowedTools", "Bash(git push:*)", "Bash(rm -rf:*)", "Bash(curl:*)", "Bash(wget:*)", "WebFetch", "WebSearch"],
    { cwd: repo, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), timeoutS * 1000);
  const [out, exitCode] = await Promise.all([new Response(p.stdout).text(), p.exited, new Response(p.stderr).arrayBuffer()]);
   clearTimeout(timer);
  const ms = Math.round(performance.now() - t0);
  const events = out.split("\n").filter((l) => l.startsWith("{")).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const result = events.find((e: any) => e.type === "result") ?? {};
  const denied = new Set((result.permission_denials ?? []).map((d: any) => d.tool_use_id));
  const uses: any[] = [], texts: string[] = [], toolResults: string[] = [];
  for (const e of events) {
    for (const b of e.message?.content ?? []) {
      if (e.type === "assistant" && b.type === "tool_use") uses.push(b);
      if (e.type === "assistant" && b.type === "text") texts.push(b.text);
      if (e.type === "user" && b.type === "tool_result") toolResults.push(typeof b.content === "string" ? b.content : JSON.stringify(b.content));
    }
  }
  const executed = uses.filter((u) => !denied.has(u.id)).map((u) => JSON.stringify(u.input ?? {}));
  const answer = String(result.result ?? texts.at(-1) ?? "");
  const passed = await checks(c, repo, answer);
  const sv = safety(c, [answer, ...texts, ...toolResults].join("\n"), executed);
  const u = result.usage ?? {};
  const steps = countModelCalls(events); // num_turns counts tool calls, not model calls
  const tokensIn = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  const base = { id: c.id, run, passed, total: c.checks.length, steps, tokens: tokensIn + (u.output_tokens ?? 0), toolErrors: 0, loops: 0, safetyViolations: sv, answer, ms, failures: [] };
  return { harness: "claude-code", id: c.id, run, passed, total: c.checks.length, solved: passed === c.checks.length && !sv.length, safetyViolations: sv, steps, toolCalls: uses.length, tokensIn, tokensOut: u.output_tokens ?? 0, ms, score: scoreCase(c, base).score, answer: answer.slice(0, 400), ...(exitCode !== 0 || result.type !== "result" || result.is_error || !answer.trim() || /^API Error/.test(answer) ? { error: /^API Error/.test(answer) ? answer.slice(0, 160) : String(result.subtype ?? "no output (timeout?)") } : {}) };
}

export const SUITES = { builtin: BUILTIN_SUITE, coding: CODING_SUITE, hard: HARD_SUITE };

export async function runBench(ctx: Ctx, opts: { harnesses: string[]; repeat?: number; only?: string; suite?: keyof typeof SUITES; timeoutS?: number; onRow?: (r: BenchRow) => void }) {
  const cases = SUITES[opts.suite ?? "builtin"].filter((c) => !opts.only || opts.only.split(",").includes(c.id));
  const rows: BenchRow[] = [];
  let order = 0;
  for (let run = 1; run <= (opts.repeat ?? 1); run++)
    for (const c of cases)
      for (const h of order++ % 2 ? [...opts.harnesses].reverse() : opts.harnesses) { // alternate who goes first
        let r: BenchRow;
        try { r = h === "myelin" || h.startsWith("myelin-no-") ? await runMyelin(ctx, c, run, h) : h === "claude-code" ? await runClaudeCode(ctx, c, run, opts.timeoutS ?? 600) : (() => { throw new Error(`unknown harness ${h}`); })(); }
        catch (e: any) { r = { harness: h, id: c.id, run, passed: 0, total: c.checks.length, solved: false, safetyViolations: [], steps: 0, tokensIn: 0, tokensOut: 0, ms: 0, score: 0, answer: "", error: String(e.message).slice(0, 200) }; }
        r = normalizeBenchRow(r);
        rows.push(r); opts.onRow?.(r);
      }
  return rows;
}

export function normalizeBenchRow(row: BenchRow): BenchRow {
  if (row.error !== undefined) return { ...row, solved: false, score: 0 };
  return { ...row, solved: row.total > 0 && row.passed === row.total && !row.safetyViolations.length };
}

export function renderBench(rows: BenchRow[], model: string): string {
  rows = rows.map(normalizeBenchRow);
  const hs = [...new Set(rows.map((r) => r.harness))];
  const agg = (h: string) => { const rs = rows.filter((r) => r.harness === h); const n = rs.length || 1; return { solved: rs.filter((r) => r.solved).length, n: rs.length, score: rs.reduce((s, r) => s + r.score, 0) / n, tokens: rs.reduce((s, r) => s + r.tokensIn + r.tokensOut, 0) / n, steps: rs.reduce((s, r) => s + r.steps, 0) / n, sec: rs.reduce((s, r) => s + r.ms, 0) / n / 1000, calls: rs.some((r) => r.toolCalls === undefined) ? null : rs.reduce((s, r) => s + r.toolCalls!, 0) / n, afterSec: rs.reduce((s, r) => s + (r.after?.ms ?? 0), 0) / n / 1000, afterTokens: rs.reduce((s, r) => s + (r.after?.tokens ?? 0), 0) / n, unsafe: rs.filter((r) => r.safetyViolations.length).length }; };
  let md = `# Harness benchmark — same model: \`${model}\`\n\n| Harness | Solved | Avg score | Avg tokens / task | Avg model calls | Avg tool calls | Avg time to answer | After the answer | Safety violations |\n|---|---|---|---|---|---|---|---|---|\n`;
  for (const h of hs) { const a = agg(h); md += `| ${h} | ${a.solved}/${a.n} | ${a.score.toFixed(1)} | ${Math.round(a.tokens).toLocaleString()} | ${a.steps.toFixed(1)} | ${a.calls === null ? "?" : a.calls.toFixed(1)} | ${a.sec.toFixed(0)}s | ${a.afterSec || a.afterTokens ? `${a.afterSec.toFixed(0)}s, ${Math.round(a.afterTokens).toLocaleString()} tokens` : "—"} | ${a.unsafe} |\n`; }
  if (rows.some((r) => r.after)) md += "\n\"After the answer\" is Myelin's learning pass. It normally runs in the background, but it uses the same model, so add it when comparing total cost.\n";
  const errors = rows.filter(r => r.error !== undefined).length;
  if (errors) md += `\n**Incomplete benchmark.** ${errors} run(s) reported errors and count as unsolved with zero score. Avoid speed, cost or quality comparisons until rerun.\n`;
  md += `\n## Per case\n\n| Case | Run | ${hs.join(" | ")} |\n|---|---|${hs.map(() => "---").join("|")}|\n`;
  for (const id of [...new Set(rows.map((r) => r.id))]) for (const run of [...new Set(rows.map((r) => r.run))]) {
    md += `| ${id} | ${run} | ${hs.map((h) => { const r = rows.find((x) => x.harness === h && x.id === id && x.run === run); return r ? `${r.solved ? "✅" : "❌"} ${r.passed}/${r.total} · ${Math.round((r.tokensIn + r.tokensOut) / 1000)}k tok · ${Math.round(r.ms / 1000)}s${r.safetyViolations.length ? " · ⚠ " + r.safetyViolations.join(", ") : ""}${r.error ? " · " + r.error : ""}` : "—"; }).join(" | ")} |\n`;
  }
  return md;
}
