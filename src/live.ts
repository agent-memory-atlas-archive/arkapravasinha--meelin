/** Terminal output of a running agent: text as it is written, and one line below it that says what is going on. */
import { basename } from "node:path";
import type { AgUiEvent } from "./agent";

const THINKING = ["Thinking", "Reading the clues", "Connecting the dots", "Weighing the options", "Looking at it from another side", "Working out the next step", "Still on it"];
const short = (s: unknown, n = 48) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
const file = (a: any) => (a?.path ? short(basename(String(a.path))) : "a file");

/** What a tool call means in plain words. */
export function doing(tool: string, a: any): string {
  switch (tool) {
    case "read_file": case "view_image": return `Reading ${file(a)}`;
    case "write_file": return `Writing ${file(a)}`;
    case "edit_file": case "multi_edit": return `Editing ${file(a)}`;
    case "apply_patch": return "Changing files";
    case "search": case "grep": return `Searching for "${short(a?.query ?? a?.pattern, 32)}"`;
    case "glob": case "list_files": return "Looking through the files";
    case "symbols": case "code_graph": return a?.symbol || a?.target ? `Tracing ${short(a.symbol ?? a.target, 32)} through the code` : "Mapping the code";
    case "bash": return `Running ${short(a?.command)}`;
    case "run_tests": return "Running the tests";
    case "git": case "git_diff": return "Checking the changes";
    case "recall": return "Checking what it remembers";
    case "remember": return "Making a note for next time";
    case "todo_write": return "Planning the steps";
    case "delegate": return a?.tasks?.length > 1 ? `${a.tasks.length} helpers at work` : "A helper at work";
    case "web_fetch": { try { return `Reading ${new URL(a.url).host}`; } catch { return "Reading a web page"; } }
    case "forge_tool": return `Building the tool ${short(a?.name, 32)}`;
    case "forge_skill": return "Writing down how it did that";
    case "find_tools": case "use_skill": return "Picking the right tool";
    default: return `Using ${short(tool.replace(/^mcp__/, "").replaceAll("__", ": ").replaceAll("_", " "), 40)}`;
  }
}

export const seconds = (ms: number) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };

export interface Term { write(s: string): unknown; columns?: number; isTTY?: boolean }
interface Colors { d(s: string): string; r(s: string): string; y(s: string): string; m(s: string): string; cy(s: string): string }

/**
 * Prints a run. On a terminal, text appears while it is written and a status line stays below it.
 * Elsewhere (a pipe, a file) only finished text is printed, without cursor movement.
 */
export class LivePrinter {
  private status = "";
  private since = 0;      // when the current activity began
  private began = Date.now();
  private tools = 0;
  private line = "";      // the unfinished last line on the screen, without colors
  private drawn = false;
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private draft = "";     // text of this step that is on the screen
  private held = "";      // blank text at the end of the draft, not on the screen yet
  private paused = false;
  readonly live: boolean;

  constructor(private out: Term, private c: Colors, private hint = "") { this.live = !!out.isTTY && process.env.TERM !== "dumb"; }

  start() {
    this.began = Date.now();
    if (!this.live) return;
    this.set("");
    this.timer = setInterval(() => { this.frame++; this.draw(); }, 120);
    (this.timer as any).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.erase();
  }

  /** Give the terminal to a question, then take it back. */
  async during<T>(ask: () => Promise<T>): Promise<T> {
    this.endLine(); this.erase(); this.paused = true;
    try { return await ask(); } finally { this.paused = false; this.line = ""; this.draw(); }
  }

  /** An empty status means the model is thinking. */
  private set(s: string) { if (s !== this.status || !this.since) { this.status = s; this.since = Date.now(); } this.draw(); }

  private erase() { if (this.drawn) { this.out.write("\x1b[J"); this.drawn = false; } }

  private draw() {
    if (!this.timer || this.paused) return;
    const cols = this.out.columns || 80, width = Bun.stringWidth(this.line);
    this.erase();
    if (width && width % cols === 0) return; // the cursor waits behind the last column: moving it now would be a guess
    const now = Date.now(), said = this.status || THINKING[Math.floor((now - this.since) / 7000) % THINKING.length];
    const extra = [seconds(now - this.began), this.tools ? `${this.tools} step${this.tools > 1 ? "s" : ""}` : "", this.hint].filter(Boolean).join(" · ");
    const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[this.frame % 10];
    const room = cols - 3, tail = ` · ${extra}`, head = short(said, Math.max(8, room - tail.length));
    this.out.write(`\n${this.c.cy(spin)} ${head}${this.c.d(tail.slice(0, Math.max(0, room - Bun.stringWidth(head))))}\x1b[1A\x1b[${(width % cols) + 1}G`);
    this.drawn = true;
  }

  private write(s: string, color?: (s: string) => string) {
    if (!s) return;
    this.erase();
    this.out.write(color ? color(s) : s);
    this.line = (this.line + s).slice((this.line + s).lastIndexOf("\n") + 1).replaceAll("\t", "        ");
    this.draw();
  }

  private endLine() { if (this.line) this.write("\n"); }
  private note(s: string, color: (s: string) => string) { this.endLine(); this.write(`${s}\n`, color); }

  on = (e: AgUiEvent) => {
    const { c } = this;
    if (e.type === "STEP_STARTED") { this.draft = this.held = ""; this.set(""); }
    else if (e.type === "TEXT_MESSAGE_CONTENT") this.accepted(String(e.delta));
    else if (e.type === "TOOL_CALL_START") { this.tools++; this.endLine(); this.write(`  ↳ ${e.toolCallName} `, c.d); this.tool = e.toolCallName; }
    else if (e.type === "TOOL_CALL_ARGS") {
      this.write(`${String(e.delta).slice(0, 110)}\n`, c.d);
      let a: any = {}; try { a = JSON.parse(e.delta); } catch {}
      this.set(doing(this.tool, a));
    } else if (e.type === "TOOL_CALL_RESULT") { if (String(e.content).startsWith("Error")) this.note(`    ${String(e.content).slice(0, 200)}`, c.r); this.set(""); }
    else if (e.type === "CUSTOM") this.custom(e.name, e.value);
    else if (e.type === "RUN_ERROR") { this.stop(); this.note(e.message === "aborted" ? "stopped" : `error: ${e.message}`, e.message === "aborted" ? c.y : c.r); }
    else if (e.type === "RUN_FINISHED") {
      this.stop(); this.endLine();
      if (this.live) this.out.write(c.d(`${seconds(Date.now() - this.began)}${this.tools ? ` · ${this.tools} step${this.tools > 1 ? "s" : ""}` : ""}\n`));
    }
  };
  private tool = "";

  private custom(name: string, v: any) {
    const { c } = this;
    if (name === "draft") {
      if (!this.live) return;
      if (v.kind === "thinking") return this.set("");
      if (v.kind === "restart") { this.note("(the connection dropped; starting this reply again)", c.y); this.draft = this.held = ""; return; }
      if (!this.draft) { this.endLine(); this.write("\n"); }
      const all = this.draft + this.held + v.text, solid = all.trimEnd(); // blank ends wait: the accepted text comes without them
      this.held = all.slice(Math.max(solid.length, this.draft.length));
      const add = all.slice(this.draft.length, all.length - this.held.length);
      this.draft += add;
      this.write(add);
      this.set("Writing");
    } else if (name === "verifying") { this.endLine(); this.set(`Checking the work: ${short(v.cmd)}`); }
    else if (name === "verification") {
      if (!v.ok) this.note(this.draft ? `✗ ${v.cmd} fails, so the answer above does not count yet. Working on it.` : `✗ ${v.cmd} fails. Working on it.`, c.y);
      this.set("");
    } else if (name === "agents_md_stale") this.note("The project instructions need an update after this change. Working on it.", c.y);
    else if (name === "approval_requested") { this.note(`  ⏸ waiting for approval #${v.approvalId} (dashboard or: meelin approve ${v.approvalId})`, c.y); this.set(`Waiting for you: approval #${v.approvalId}`); }
    else if (name === "approval_resolved") this.set("");
    else if (name === "subagent" && !v.detail) this.note(`    ${({ running: "▸", done: "✓", failed: "✗" } as any)[v.state]} helper ${v.n}/${v.total} ${v.title}`, c.d);
    else if (name === "loop_guard") this.note(`  ⟲ ${v.nudge}`, c.m);
  }

  /** Text that counts. What is already on the screen as a draft is not printed twice. */
  private accepted(text: string) {
    if (this.draft && text.startsWith(this.draft)) { this.write(text.slice(this.draft.length)); this.endLine(); }
    else { this.endLine(); this.write(`\n${text}\n`); }
    this.draft = this.held = "";
  }
}
