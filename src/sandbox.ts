/**
 * The operating system's sandbox: sandbox-exec on macOS, bubblewrap on Linux. Native Windows has neither.
 * Shell commands may write to the project, temporary folders and package caches, and cannot read keys and logins.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { globalDir, type Ctx } from "./config";

export function sandboxAvailable(): "macos" | "bwrap" | null {
  if (platform() === "darwin" && existsSync("/usr/bin/sandbox-exec")) return "macos";
  if (platform() === "linux" && bwrapWorks()) return "bwrap";
  return null;
}
let bwrapOk: boolean | undefined;
/** Installed is not enough: Ubuntu 24.04 and many containers do not let it create namespaces. */
function bwrapWorks(): boolean {
  if (bwrapOk !== undefined) return bwrapOk;
  if (!Bun.which("bwrap")) return (bwrapOk = false);
  return (bwrapOk = Bun.spawnSync(["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "true"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0);
}

export const shellSandboxed = (ctx: Ctx) => ctx.config.sandbox.shell && !!sandboxAvailable();

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
const CACHES = [".cache", ".npm", ".bun", ".yarn", ".pnpm-store", ".local/share/pnpm", ".cargo", ".rustup", "go", ".gradle", ".m2", ".nuget", ".dotnet", ".deno", ".gem", ".pub-cache", "Library/Caches", "Library/pnpm"];
const SECRETS = [".ssh", ".aws", ".config/gcloud", ".azure", ".kube", ".gnupg", ".config/gh", ".netrc", "Library/Keychains"];
const SSH_OPEN = ["known_hosts", "config"]; // enough for git over ssh when the key is in the agent

/** A worktree keeps its history in the main repository's .git folder. */
const common = new Map<string, string | null>();
function gitDir(cwd: string): string | null {
  if (!common.has(cwd)) {
    const r = Bun.spawnSync(["git", "rev-parse", "--git-common-dir"], { cwd, stderr: "ignore" });
    common.set(cwd, r.exitCode === 0 ? real(resolve(cwd, r.stdout.toString().trim())) : null);
  }
  return common.get(cwd)!;
}

export function shellSandboxArgv(ctx: Ctx, argv: string[], dir: string): string[] {
  if (!shellSandboxed(ctx)) return argv;
  const cwd = real(dir), home = real(homedir()), own = ctx.config.sandbox, git = gitDir(cwd);
  const write = [cwd, ...(git ? [git] : []), ...CACHES.map((d) => join(home, d)), ...(own.write ?? []).map((d) => real(d.replace(/^~(?=\/|$)/, home)))];
  // Git runs what is in hooks: writing there would be a way out.
  const keep = [join(cwd, ".meelin"), ...(git ? [join(git, "hooks")] : [])], secret = [...SECRETS.map((d) => join(home, d)), real(globalDir())];
  if (sandboxAvailable() === "macos") {
    const q = JSON.stringify, sub = (l: string[]) => l.map((p) => `(subpath ${q(p)})`).join(" ");
    return ["/usr/bin/sandbox-exec", "-p", [
      "(version 1)", "(allow default)", "(deny file-write*)",
      `(allow file-write* ${sub([...write, real(tmpdir()), "/private/tmp", "/private/var/folders", "/dev"])})`,
      `(deny file-write* ${sub(keep)})`,
      `(deny file-read* file-write* ${sub(secret)})`,
      `(allow file-read* ${SSH_OPEN.map((f) => `(literal ${q(join(home, ".ssh", f))})`).join(" ")} (regex #"/\\.ssh/[^/]+\\.pub$"))`,
      ...(own.network === false ? ["(deny network*)", "(allow network* (local unix-socket))"] : []),
    ].join("\n"), ...argv];
  }
  const there = (l: string[]) => l.filter((p) => existsSync(p)), ssh = SSH_OPEN.map((f) => join(home, ".ssh", f));
  const isDir = (p: string) => !p.endsWith(".netrc");
  return [
    "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--bind", "/tmp", "/tmp", "--bind", real(tmpdir()), real(tmpdir()),
    ...there(write).flatMap((p) => ["--bind", p, p]), ...there(keep).flatMap((p) => ["--ro-bind", p, p]),
    ...there(secret).flatMap((p) => (isDir(p) ? ["--tmpfs", p] : ["--ro-bind", "/dev/null", p])), ...there(ssh).flatMap((p) => ["--ro-bind", p, p]),
    ...(own.network === false ? ["--unshare-net"] : []), "--die-with-parent", "--chdir", cwd, ...argv,
  ];
}

export const looksBlocked = (out: string) => /operation not permitted|read-only file system|\bEPERM\b|\bEROFS\b/i.test(out);
