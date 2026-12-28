/** Turns JUnit files from `bun test` into Markdown for the GitHub run page and the release notes: test-report.ts <file.xml>… */
import { basename } from "node:path";
import { readFileSync } from "node:fs";

export interface Suite { name: string; passed: number; failed: { name: string; file: string; why: string }[]; skipped: string[]; seconds: number }

const plain = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, "&");

export function parseJunit(name: string, xml: string): Suite {
  const s: Suite = { name, passed: 0, failed: [], skipped: [], seconds: 0 };
  for (const m of xml.matchAll(/<testcase\b((?:[^>"]|"[^"]*")*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const at = (k: string) => plain(new RegExp(`\\b${k}="([^"]*)"`).exec(m[1])?.[1] ?? ""), inner = m[2] ?? "";
    const title = [at("classname"), at("name")].filter(Boolean).join(" > ");
    s.seconds += Number(at("time")) || 0;
    if (/<(failure|error)\b/.test(inner)) s.failed.push({ name: title, file: [at("file"), at("line")].filter(Boolean).join(":"), why: plain(/\bmessage="([^"]*)"/.exec(inner)?.[1] || inner.replace(/<!\[CDATA\[|\]\]>|<[^>]+>/g, "")).trim().slice(0, 600) });
    else if (/<skipped\b/.test(inner)) s.skipped.push(title);
    else s.passed++;
  }
  return s;
}

export function report(suites: Suite[]): string {
  const cell = (t: string) => t.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|").replace(/</g, "&lt;");
  const out = ["| Tests on | Passed | Failed | Skipped | Time |", "|---|---|---|---|---|", ...suites.map((s) => `| ${cell(s.name)} | ${s.passed} | ${s.failed.length} | ${s.skipped.length} | ${s.seconds.toFixed(1)} s |`)];
  for (const s of suites) {
    if (!s.passed && !s.failed.length) out.push("", `**${cell(s.name)}: no test results.**`);
    for (const f of s.failed) out.push("", `**Failed on ${cell(s.name)}:** ${cell(f.name)}${f.file ? ` (${cell(f.file)})` : ""}`, ...(f.why ? ["", ...f.why.split("\n").map((l) => `    ${l}`)] : []));
    if (s.skipped.length) out.push("", `<details><summary>Skipped on ${cell(s.name)}</summary>`, "", ...s.skipped.map((n) => `- ${cell(n)}`), "", "</details>");
  }
  return out.join("\n") + "\n";
}

if (import.meta.main) {
  const suites = process.argv.slice(2).map((f) => { let xml = ""; try { xml = readFileSync(f, "utf8"); } catch {} return parseJunit(basename(f).replace(/^tests-|\.xml$/g, ""), xml); });
  console.log(report(suites));
}
