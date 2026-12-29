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

/** `root` and everything below it, from [pid, parent] pairs. */
export function descendants(pairs: [number, number][], roots: number[]): number[] {
  const kids = new Map<number, number[]>();
  for (const [p, parent] of pairs) if (p && p !== parent) kids.set(parent, [...(kids.get(parent) ?? []), p]);
  const all = new Set(roots);
  for (const p of all) for (const k of kids.get(p) ?? []) all.add(k); // a Set also visits what is added on the way
  return [...all];
}

/** Rows of Git Bash's `ps`: PID PPID PGID WINPID …, sometimes with a state letter in front. */
export const msysRows = (out: string) => out.split(/\r?\n/).map((l) => l.match(/^\s*(?:[A-Z]\s+)?(\d+)\s+(\d+)\s+\d+\s+(\d+)\s/)).filter((m) => !!m).map((m) => ({ pid: +m[1], ppid: +m[2], win: +m[3] }));

/** Stop a process and everything it started: stopping only the shell would leave the test run behind it alive. */
export function killTree(pid: number) {
  const run = (cmd: string[]) => { try { return Bun.spawnSync(cmd, { stdin: "ignore", stderr: "ignore", timeout: 10_000 }).stdout.toString(); } catch { return ""; } };
  const pairs = (out: string) => out.split(/\r?\n/).map((l) => l.trim().split(/\s+/).map(Number) as [number, number]);
  let all: number[];
  if (WINDOWS) {
    all = descendants(pairs(run(["powershell", "-NoProfile", "-NonInteractive", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'])), [pid]);
    // Programs started by Git Bash have no living Windows parent. Its own list still knows who started them.
    const bash = gitBash(), ps = bash && [join(dirname(bash), "ps.exe"), join(dirname(bash), "..", "usr", "bin", "ps.exe")].find((p) => existsSync(p));
    if (ps) {
      const rows = msysRows(run([ps]));
      const below = new Set(descendants(rows.map((r) => [r.pid, r.ppid]), rows.filter((r) => all.includes(r.win)).map((r) => r.pid)));
      all = [...new Set([...all, ...rows.filter((r) => below.has(r.pid)).map((r) => r.win)])];
    }
    run(["taskkill", "/F", ...all.flatMap((p) => ["/PID", String(p)])]);
    return;
  }
  all = descendants(pairs(run(["ps", "-Ao", "pid=,ppid="])), [pid]);
  for (const p of all.reverse()) try { process.kill(p); } catch {} // already gone
}
