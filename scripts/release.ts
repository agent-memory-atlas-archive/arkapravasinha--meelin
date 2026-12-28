/**
 * Decides the next version from the commits since the last tag, and writes it down. Used by .github/workflows/publish.yml.
 *   bun scripts/release.ts plan [auto|patch|minor|major]   what would happen (also to $GITHUB_OUTPUT)
 *   bun scripts/release.ts write <version>                 package.json + CHANGELOG.md; prints the release notes
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

export type Level = "major" | "minor" | "patch";
export interface Commit { hash: string; subject: string; body: string; files: string[] }

const SHIPPED = /^(bin|src|web)\/|^package\.json$/; // what users get
const QUIET = ["docs", "chore", "ci", "test", "tests", "refactor", "style", "build"];
const parse = (subject: string) => { const m = /^(\w+)(?:\([^)]*\))?(!)?:\s*(.+)$/.exec(subject); return m ? { type: m[1].toLowerCase(), breaking: !!m[2], text: m[3] } : { type: "", breaking: false, text: subject }; };

/** "feat:" is a new feature, "fix:" a fix, "!" a breaking change. A plain message counts as a fix if it changed what users get. */
export function levelOf(c: Commit): Level | null {
  if (/\[skip release\]/i.test(c.subject + c.body)) return null;
  const { type, breaking } = parse(c.subject);
  if (breaking || /^BREAKING[ -]CHANGE:/m.test(c.body)) return "major";
  if (type === "feat") return "minor";
  if (type === "fix" || type === "perf") return "patch";
  return QUIET.includes(type) || !c.files.some((f) => SHIPPED.test(f)) ? null : "patch";
}

export function bump(version: string, level: Level): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`not a version: ${version}`);
  const [a, b, c] = m.slice(1).map(Number);
  if (level === "patch") return `${a}.${b}.${c + 1}`;
  return level === "major" && a > 0 ? `${a + 1}.0.0` : `${a}.${b + 1}.0`; // before 1.0, a breaking change is a minor version
}

export interface Plan { action: "release" | "publish" | "none"; version: string; why: string }
/** `tag`: last released version, if any. `onNpm`: whether npm already has that one (or, with no tag, the one in package.json). */
export function plan(s: { tag: string | null; pkg: string; onNpm: boolean; commits: Commit[]; force?: Level }): Plan {
  if (s.tag && !s.onNpm) return { action: "publish", version: s.tag, why: `v${s.tag} is tagged but not on npm: finishing it` };
  if (!s.tag && !s.onNpm) return { action: "release", version: s.pkg, why: "first release" };
  const levels = s.commits.map(levelOf), level = s.force ?? (["major", "minor", "patch"] as const).find((l) => levels.includes(l));
  if (!level) return { action: "none", version: s.tag ?? s.pkg, why: "no change that users would notice" };
  return { action: "release", version: bump(s.tag ?? s.pkg, level), why: `${s.force ? "asked for" : "commits call for"} a ${level} version` };
}

export function notes(commits: Commit[]): string {
  const groups: [string, string[]][] = [["Breaking changes", []], ["New", []], ["Fixed and improved", []]];
  for (const c of commits) {
    const l = levelOf(c); if (!l) continue;
    const t = parse(c.subject).text;
    groups[["major", "minor", "patch"].indexOf(l)][1].push(`- ${t[0].toUpperCase()}${t.slice(1)} (${c.hash.slice(0, 7)})`);
  }
  return groups.filter(([, l]) => l.length).map(([h, l]) => `### ${h}\n\n${l.join("\n")}`).join("\n\n") || "Maintenance release.";
}

export const changelog = (old: string, version: string, date: string, body: string) =>
  `# Changelog\n\n## ${version} (${date})\n\n${body}\n${old.replace(/^# Changelog\n/, "")}`;

/* ------------------------------------------------------------------ command line */
const run = (...cmd: string[]) => { const r = Bun.spawnSync(cmd); if (r.exitCode) throw new Error(`${cmd.join(" ")}: ${r.stderr}`); return r.stdout.toString(); };

function lastTag(): string | null {
  return run("git", "tag", "--merged", "HEAD", "--list", "v*", "--sort=-v:refname").split("\n").find((t) => /^v\d+\.\d+\.\d+$/.test(t))?.slice(1) ?? null;
}
/** Without a tag, the commit that set the version in package.json is where that version starts. */
function commitsSince(tag: string | null): Commit[] {
  const out = run("git", "log", "--no-merges", "--format=%x1e%H%x1f%s%x1f%b%x1f", "--name-only", tag ? `v${tag}..HEAD` : "HEAD");
  return out.split("\x1e").slice(1).map((r) => { const [hash, subject, body, files] = r.split("\x1f"); return { hash, subject, body, files: files.split("\n").filter(Boolean) }; });
}
async function onNpm(name: string, version: string): Promise<boolean> {
  const r = await fetch(`https://registry.npmjs.org/${name}/${version}`);
  if (r.ok) return true;
  if (r.status === 404) return false;
  throw new Error(`npm answered ${r.status}`); // unknown is not "no"
}

if (import.meta.main) {
  const [cmd, arg] = process.argv.slice(2), file = readFileSync("package.json", "utf8"), pkg = JSON.parse(file), tag = lastTag();
  if (cmd === "plan") {
    const force = arg && arg !== "auto" ? (arg as Level) : undefined;
    if (force && !["major", "minor", "patch"].includes(force)) throw new Error(`unknown level: ${arg}`);
    const p = plan({ tag, pkg: pkg.version, onNpm: await onNpm(pkg.name, tag ?? pkg.version), commits: commitsSince(tag), force });
    console.log(`${p.action} ${p.version}: ${p.why}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `action=${p.action}\nversion=${p.version}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `**${p.action === "none" ? "No release" : `Release ${p.version}`}**: ${p.why}\n`);
  } else if (cmd === "write" && /^\d+\.\d+\.\d+$/.test(arg ?? "")) {
    const body = tag ? notes(commitsSince(tag)) : "First public release.";
    writeFileSync("package.json", file.replace(/("version":\s*")[^"]+/, `$1${arg}`));
    writeFileSync("CHANGELOG.md", changelog(existsSync("CHANGELOG.md") ? readFileSync("CHANGELOG.md", "utf8") : "", arg, new Date().toISOString().slice(0, 10), body));
    console.log(body);
  } else throw new Error("usage: release.ts plan [auto|patch|minor|major] | write <version>");
}
