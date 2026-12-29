/** Slash commands of the interactive chat: the list shown while typing "/", and what each one runs. */
import { clearScreenDown, cursorTo, moveCursor } from "node:readline";

export interface Slash {
  name: string;
  desc: string;
  args?: string;
  /** The `meelin` command it runs. Without it, the chat handles the command itself. */
  cli?: string[];
  /** Arguments used when none are typed. */
  bare?: string[];
}

export const SLASH: Slash[] = [
  { name: "help", desc: "Show these commands" },
  { name: "model", args: "[provider/model]", desc: "Show or switch the model of this chat" },
  { name: "role", args: "<role>", desc: "Switch the role of this chat" },
  { name: "clear", desc: "Start a new conversation" },
  { name: "doctor", desc: "Check runtime, models, sandbox, git and connectors", cli: ["doctor"] },
  { name: "settings", args: "[get|set <key> <value>]", desc: "Show or change settings", cli: ["config"] },
  { name: "setup", desc: "Connect a model, step by step", cli: ["setup"] },
  { name: "models", args: "<provider>", desc: "List the models of a provider", cli: ["models"] },
  { name: "providers", desc: "List providers, or add and test one", cli: ["providers"] },
  { name: "use", args: "<provider/model>", desc: "Switch the model for good", cli: ["use"] },
  { name: "tasks", desc: "List the cards on the board", cli: ["task"], bare: ["ls"] },
  { name: "approvals", desc: "Actions that wait for you", cli: ["approvals"] },
  { name: "approve", args: "<id> [note]", desc: "Allow a waiting action", cli: ["approve"] },
  { name: "deny", args: "<id> [note]", desc: "Refuse a waiting action", cli: ["deny"] },
  { name: "jobs", desc: "Recurring jobs", cli: ["jobs"] },
  { name: "search", args: "<words>", desc: "Search code and knowledge", cli: ["search"] },
  { name: "recall", args: "<words>", desc: "Search what Meelin remembers", cli: ["recall"] },
  { name: "memory", desc: "List or add memories", cli: ["memory"], bare: ["ls"] },
  { name: "learn", desc: "What Meelin has learned, and from where", cli: ["learn"] },
  { name: "study", desc: "Study the next part of the project", cli: ["study"] },
  { name: "index", desc: "Index changed files", cli: ["index"] },
  { name: "tools", desc: "Self-made tools: list, show, approve, keep", cli: ["forge"], bare: ["ls"] },
  { name: "skills", desc: "Skills Meelin has written", cli: ["skills"] },
  { name: "agents", desc: "Is AGENTS.md up to date?", cli: ["agents"] },
  { name: "mcp", args: "[list|add|test|login]", desc: "MCP servers", cli: ["mcp"], bare: ["list"] },
  { name: "brain", desc: "Where the brain lives and what is connected", cli: ["brain"] },
  { name: "update", desc: "Get the newest version", cli: ["update"] },
  { name: "exit", desc: "Leave the chat" },
];

const ALIAS: Record<string, string> = { config: "settings", quit: "exit", forge: "tools", task: "tasks", commands: "help", "?": "help", new: "clear" };

/** Split a command line on spaces, keeping "quoted parts" together. */
export const words = (s: string) => [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

/** null: not a slash command, so it is a message for the agent. A path such as /etc/hosts is a message too. */
export function parseSlash(line: string): { cmd?: Slash; name: string; rest: string; run?: string[] } | null {
  const m = line.match(/^\/([\w?-]*)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const typed = (m[1] || "help").toLowerCase(), name = ALIAS[typed] ?? typed, rest = (m[2] ?? "").trim();
  const cmd = SLASH.find((s) => s.name === name);
  if (!cmd?.cli) return { cmd, name, rest };
  const args = words(rest);
  if (cmd.name === "mcp" && args[0] === "serve") return { cmd, name, rest }; // speaks a protocol on stdin, no use in a chat
  return { cmd, name, rest, run: [...cmd.cli, ...(args.length ? args : cmd.bare ?? [])] };
}

/** Commands for what has been typed so far: names that start with it, then names that contain it. */
export function matching(line: string): Slash[] {
  const m = line.match(/^\/([\w?-]*)$/);
  if (!m) return [];
  const q = m[1].toLowerCase();
  const starts = SLASH.filter((s) => s.name.startsWith(q) || Object.entries(ALIAS).some(([a, n]) => q && n === s.name && a.startsWith(q)));
  return [...starts, ...SLASH.filter((s) => q.length > 1 && !starts.includes(s) && s.name.includes(q))];
}

export const slashLine = (s: Slash) => `/${s.name}${s.args ? ` ${s.args}` : ""}`;

/** Tab completion for node:readline. */
export function complete(line: string): [string[], string] {
  return [matching(line).map((s) => `/${s.name} `), line];
}

/** Show matching commands under the prompt while the line starts with "/". Returns a function that stops it. */
export function slashMenu(rl: any, input: NodeJS.ReadStream, out: NodeJS.WriteStream, dim: (s: string) => string): () => void {
  if (!input.isTTY || !out.isTTY) return () => {};
  let shown = false;
  const draw = (_: string, key?: { name?: string }) => {
    const line: string = rl.line ?? "", enter = key?.name === "return" || key?.name === "enter";
    const list = enter || rl.cursor !== line.length ? [] : matching(line);
    if (!shown && !list.length) return;
    clearScreenDown(out);
    shown = list.length > 0;
    if (!shown) return;
    const max = Math.max(3, Math.min(10, (out.rows ?? 24) - 4)), width = (out.columns ?? 80) - 1;
    const rows = list.slice(0, max).map((s) => `  ${slashLine(s).padEnd(34)} ${s.desc}`.slice(0, width));
    if (list.length > max) rows.push(`  … ${list.length - max} more: keep typing, or /help`.slice(0, width));
    const col = rl.getCursorPos().cols;
    out.write(rows.map((r) => `\n${dim(r)}`).join(""));
    moveCursor(out, 0, -rows.length);
    cursorTo(out, col);
  };
  input.on("keypress", draw);
  return () => { input.off("keypress", draw); };
}
