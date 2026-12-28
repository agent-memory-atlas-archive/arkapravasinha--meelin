import { describe, expect, test } from "bun:test";
import { bump, changelog, levelOf, notes, plan, type Commit } from "../scripts/release";
import { parseJunit, report } from "../scripts/test-report";

const c = (subject: string, files = ["src/a.ts"], body = ""): Commit => ({ hash: "abcdef1234", subject, body, files });

describe("next version", () => {
  test("follows the commit messages; plain messages count only if users get the change", () => {
    expect(["fix: a", "perf(x): a", "feat: a", "feat(ui)!: a", "docs: a", "chore: a", "Repair the board", "feat: a [skip release]"].map((s) => levelOf(c(s)))).toEqual(["patch", "patch", "minor", "major", null, null, "patch", null]);
    expect(levelOf(c("Reword the guide", ["docs/x.md", ".github/workflows/a.yml"]))).toBeNull();
    expect(levelOf(c("refactor: x", ["src/a.ts"], "text\n\nBREAKING CHANGE: new format"))).toBe("major");
  });
  test("bumps, with breaking changes as minor before 1.0", () => {
    expect([bump("0.1.9", "patch"), bump("0.1.9", "minor"), bump("0.1.9", "major"), bump("1.2.3", "major"), bump("1.2.3", "minor")]).toEqual(["0.1.10", "0.2.0", "0.2.0", "2.0.0", "1.3.0"]);
    expect(() => bump("1.0.0-beta", "patch")).toThrow("not a version");
  });
  test("plan: first release, nothing to do, biggest change wins, forced, unfinished publish", () => {
    const base = { tag: "0.1.0", pkg: "0.1.0", onNpm: true };
    expect(plan({ tag: null, pkg: "0.1.0", onNpm: false, commits: [] })).toMatchObject({ action: "release", version: "0.1.0" });
    expect(plan({ ...base, commits: [c("docs: a")] }).action).toBe("none");
    expect(plan({ ...base, commits: [c("fix: a"), c("feat: b"), c("fix: c")] }).version).toBe("0.2.0");
    expect(plan({ ...base, commits: [], force: "patch" }).version).toBe("0.1.1");
    expect(plan({ ...base, tag: "0.1.1", onNpm: false, commits: [c("feat: b")] })).toMatchObject({ action: "publish", version: "0.1.1" });
  });
  test("notes and changelog", () => {
    const body = notes([c("feat: add x"), c("fix(ui): y"), c("docs: z")]);
    expect(body).toBe("### New\n\n- Add x (abcdef1)\n\n### Fixed and improved\n\n- Y (abcdef1)");
    const one = changelog("", "0.1.0", "2026-01-01", "First."), two = changelog(one, "0.1.1", "2026-01-02", "Next.");
    expect(two).toBe("# Changelog\n\n## 0.1.1 (2026-01-02)\n\nNext.\n\n## 0.1.0 (2026-01-01)\n\nFirst.\n");
  });
});

test("test report: counts, reasons and skipped tests; missing results are said, not shown as success", () => {
  const xml = `<testsuites><testsuite name="f"><testcase name="a &gt; b" classname="s" time="0.5" file="t.ts" /><testcase name="bad | one" classname="" time="1" file="t.ts" line="7"><failure type="AssertionError" message="Expected: 1&#10;Received: 2" /></testcase><testcase name="later" classname="" time="0"><skipped /></testcase></testsuite></testsuites>`;
  const s = parseJunit("linux", xml);
  expect(s).toMatchObject({ passed: 1, skipped: ["later"], seconds: 1.5, failed: [{ name: "bad | one", file: "t.ts:7" }] });
  const md = report([s, parseJunit("windows", "")]);
  expect(md).toContain("| linux | 1 | 1 | 1 | 1.5 s |");
  expect(md).toContain("bad \\| one (t.ts:7)\n\n    Expected: 1");
  expect(md).toContain("**windows: no test results.**");
});
