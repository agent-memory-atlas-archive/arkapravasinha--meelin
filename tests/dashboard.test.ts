import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { doing } from "../src/live";
import { PANEL_KIT_CSS } from "../src/ui";

const html = readFileSync(join(import.meta.dir, "../web/index.html"), "utf8");
const script = html.slice(html.lastIndexOf("<script>\n") + 9, html.lastIndexOf("</script>"));

function lum(hex: string) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const full = (h: string) => (h.length === 4 ? "#" + [...h.slice(1)].map((c) => c + c).join("") : h);
const tokens = (css: string) => Object.fromEntries([...css.matchAll(/--([\w-]+):(#[0-9a-f]{3,6})\b/gi)].map((m) => [m[1], full(m[2])]));

describe("dashboard page", () => {
  test("the script parses and every inline handler calls something that exists", () => {
    new Function(script);
    const defined = new Set([...script.matchAll(/(?:function|const|let)\s+(\w+)/g)].map((m) => m[1]));
    for (const m of script.matchAll(/(?:,|\blet |\bconst )\s*(\w+)=/g)) defined.add(m[1]);
    const called = [...html.matchAll(/on(?:click|change)="(\w+)\(/g)].map((m) => m[1]);
    expect(called.length).toBeGreaterThan(40);
    expect([...new Set(called)].filter((f) => !defined.has(f) && !["confirm"].includes(f))).toEqual([]);
  });
  test("a slash command in the chat box is told apart from a message that starts with a path", () => {
    const cmds = script.slice(script.indexOf("const CHAT_CMDS=["), script.indexOf("\nfunction lastChange")), one = script.split("\n").find((l) => l.startsWith("const cmdOf="))!;
    const cmdOf = new Function(`const pageOf = () => {};\n${cmds}\n${one}\nreturn cmdOf`)();
    expect(cmdOf("/plan fix the cart")).toMatchObject({ c: { n: "plan" }, rest: "fix the cart" });
    expect(cmdOf("/UNDO")).toMatchObject({ c: { n: "undo" }, rest: "" });
    for (const t of ["/etc/hosts is wrong", "/nope", "plan it", "a /plan"]) expect(cmdOf(t)).toBeNull();
  });
  test("two live refreshes at once both happen, and one job asked for twice runs once", async () => {
    const line = script.split("\n").find((l) => /\bsoon=/.test(l))!;
    const soon = new Function(`${line.slice(0, line.indexOf("const live"))}; return soon`)();
    let board = 0, counts = 0;
    const b = () => board++, c = () => counts++;
    soon(b); soon(c); soon(b);
    await Bun.sleep(300);
    expect([board, counts]).toEqual([1, 1]);
  });
  test("the chat says what it is doing in the same words as the terminal", () => {
    const part = script.slice(script.indexOf("function doing("), script.indexOf("/** Text that is still being written"));
    const say = new Function(`${part}; return doing`)();
    const calls: [string, any][] = [["read_file", { path: "src/app.ts" }], ["edit_file", {}], ["grep", { pattern: "a  b" }], ["bash", { command: "x".repeat(90) }], ["delegate", { tasks: [1, 2] }], ["forge_tool", { name: "count" }], ["run_tests", {}], ["mcp__jira__get_issue", {}]];
    for (const [tool, args] of calls) expect(say(tool, JSON.stringify(args))).toBe(doing(tool, args));
    expect(say("read_file", "{broken")).toBe("Reading a file");
  });
  test("ids in the page shell are unique, so one element never hides another", () => {
    const shell = html.slice(html.indexOf("<body>"), html.lastIndexOf("<script>\n")), ids = [...shell.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    expect(ids.filter((x, i) => ids.indexOf(x) !== i)).toEqual([]);
  });
  test("text is readable on every surface, light and dark, here and in agent-made panels", () => {
    const root = html.indexOf(":root{"), light = html.indexOf(":root[data-theme=light]{"), kitLight = PANEL_KIT_CSS.indexOf("@media (prefers-color-scheme:light)");
    const themes = { dark: tokens(html.slice(root, light)), light: tokens(html.slice(light, html.indexOf("}", light))), kitDark: tokens(PANEL_KIT_CSS.slice(0, kitLight)), kitLight: tokens(PANEL_KIT_CSS.slice(kitLight, PANEL_KIT_CSS.indexOf("}}", kitLight))) };
    const low: string[] = [];
    for (const [name, t] of Object.entries(themes)) {
      for (const text of ["text", "text-2", "text-3", "accent", "ok", "warn", "bad"]) for (const on of ["surface", "surface-2", "bg"]) if (contrast(t[text], t[on]) < 4.5) low.push(`${name} ${text} on ${on}: ${contrast(t[text], t[on]).toFixed(2)}`);
      if (t["accent-text"] && contrast(t["accent-text"], t.accent) < 4.5) low.push(`${name} button text`);
    }
    expect(low).toEqual([]);
  });
});
