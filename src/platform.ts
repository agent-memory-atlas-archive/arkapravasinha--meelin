/** What differs between Windows and the rest. Paths kept in the brain, shown to a model or matched by a rule always use "/". */
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";

export const WINDOWS = process.platform === "win32";

export const slashed = (p: string) => (WINDOWS ? p.replaceAll("\\", "/") : p);
export const relPath = (from: string, to: string) => slashed(relative(from, to));

/** Git for Windows normally puts only `git` on PATH. Its bash and grep sit next to it. */
const gitRoots = () => {
  const git = Bun.which("git"), env = process.env;
  return [...(git ? [dirname(dirname(git)), dirname(dirname(dirname(git)))] : []), ...[env.ProgramFiles, env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs")].filter(Boolean).map((d) => join(d!, "Git"))];
};
let bash: string | null | undefined;
export function gitBash(): string | null {
  if (bash !== undefined) return bash;
  const own = gitRoots().map((r) => join(r, "bin", "bash.exe")).find((p) => existsSync(p));
  const onPath = Bun.which("bash");
  return (bash = own ?? (onPath && !/system32|windowsapps/i.test(onPath) ? onPath : null)); // those two are WSL: another file system
}
export function grepPath(): string | null {
  return Bun.which("grep") ?? (WINDOWS ? gitRoots().map((r) => join(r, "usr", "bin", "grep.exe")).find((p) => existsSync(p)) ?? null : null);
}

/** Names Windows reads as another name: "x." and "x " as "x", "x:stream" as part of x, "GIT~1" as ".git". */
export const aliasName = (name: string) => /[. ]$|:|~\d/.test(name) && name !== "." && name !== "..";

/** Stop a process and everything it started: stopping only the shell would leave the test run behind it alive. */
export function killTree(pid: number) {
  if (WINDOWS) { Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(pid)]); return; }
  const kids = new Map<number, number[]>();
  for (const l of Bun.spawnSync(["ps", "-Ao", "pid=,ppid="]).stdout.toString().split("\n")) {
    const [p, parent] = l.trim().split(/\s+/).map(Number);
    if (p) kids.set(parent, [...(kids.get(parent) ?? []), p]);
  }
  const all = [pid];
  for (const p of all) all.push(...(kids.get(p) ?? []));
  for (const p of all.reverse()) try { process.kill(p); } catch {} // already gone
}
