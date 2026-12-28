import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { call, makeCtx, resetModel, scriptModel } from "./helpers";
import { sanitizeWorkspace, DEFAULT_CONFIG, type Ctx } from "../src/config";
import { validateConfig } from "../src/configapi";
import { remember } from "../src/brain";
import { runAgent } from "../src/agent";
import { indexCode } from "../src/indexer";
import { studyTick } from "../src/study";
import { allTools } from "../src/tools";
import { cleanLine, collectProposals, decideProposal, describeRepo, guideStatus, listProposals, parseBlock, planGuides, proposeRule, refreshGuides, rootInstructions, staleRefs, writeGuides } from "../src/agentsmd";

afterEach(resetModel);
const five = (d: string) => Object.fromEntries(["a", "b", "c", "d", "index"].map((n) => [`${d}/${n}.ts`, `export function ${n}Of${d.split("/").pop()}() {\n  return 1;\n}\n`]));
const FILES = { "package.json": JSON.stringify({ name: "shop", scripts: { test: "bun test", lint: "echo ok", secretDeploy: "x" } }), "bun.lock": "", "README.md": "# Shop\n", ...five("src/billing"), "src/tax/rate.ts": "export const rate = 0.2;\n" };
const read = (c: Ctx, f: string) => readFileSync(join(c.root, f), "utf8");
const put = (c: Ctx, f: string, t: string) => { mkdirSync(dirname(join(c.root, f)), { recursive: true }); writeFileSync(join(c.root, f), t); };
const init = (c: Ctx, words = {}) => writeGuides(c, planGuides(c, { create: true, words }), "human");
const state = (c: Ctx, f = "AGENTS.md") => planGuides(c).find((g) => g.path === f)?.state;

describe("create", () => {
  test("one AGENTS.md; only the larger folder gets a reference file, which is linked and holds no rules", () => {
    const c = makeCtx(FILES);
    expect(init(c, { overview: "A shop.", purposes: { "src/billing": "Invoices" } }).written).toEqual(["AGENTS.md", "docs/agents/src/billing.md"]);
    const t = read(c, "AGENTS.md");
    expect(t).toContain("A shop.");
    expect(t).toContain("- test: `bun run test`");
    expect(t).not.toContain("secretDeploy");
    expect(t).toContain("- `src/billing/` — Invoices ([details](docs/agents/src/billing.md))");
    expect(t).toContain("- `src/tax/`\n");
    const ref = read(c, "docs/agents/src/billing.md");
    expect(ref).toContain("Reference only");
    expect(ref).toContain("- `index.ts` (indexOfbilling)");
    expect(existsSync(join(c.root, "src/billing/AGENTS.md"))).toBe(false);
    expect(planGuides(c).every((g) => g.state === "current")).toBe(true);
  });
  test("text that is already there stays byte for byte", () => {
    const mine = "# Mine\n\nAlways use tabs.\n";
    const c = makeCtx({ ...FILES, "AGENTS.md": mine });
    expect(state(c)).toBe("unmanaged");
    expect(refreshGuides(c).written).toEqual([]);
    init(c);
    expect(read(c, "AGENTS.md").startsWith(mine)).toBe(true);
  });
  test("references can be left out", () => {
    const c = makeCtx(FILES);
    expect(writeGuides(c, planGuides(c, { create: true, references: false }), "human").written).toEqual(["AGENTS.md"]);
    put(c, "src/billing/more.ts", "export const more = 1;\n");
    expect(refreshGuides(c).written).toEqual([]); // and are not added later
  });
  test("descriptions: only for real folders, cleaned", async () => {
    const c = makeCtx(FILES);
    scriptModel([], () => ({ overview: "Shop <!-- meelin:end --> app", purposes: { "src/billing/": "Invoices", "src/ghost": "x" } }));
    expect(await describeRepo(c)).toEqual({ overview: "Shop meelin:end app", purposes: { "src/billing": "Invoices" } });
  });
});

describe("keeping it current", () => {
  test("a new script, a new folder and a removed folder are picked up; purposes and own text survive", () => {
    const c = makeCtx(FILES);
    init(c, { purposes: { "src/billing": "Invoices", "src/tax": "Tax" } });
    put(c, "AGENTS.md", read(c, "AGENTS.md").replace("— Invoices", "— Invoices and credit notes") + "\nMy own closing words.\n");
    put(c, "package.json", JSON.stringify({ scripts: { test: "bun test", build: "x" } }));
    for (const [f, t] of Object.entries(five("src/orders"))) put(c, f, t);
    rmSync(join(c.root, "src/tax"), { recursive: true });
    expect(refreshGuides(c).written).toEqual(["AGENTS.md", "docs/agents/src/orders.md"]);
    const t = read(c, "AGENTS.md");
    expect(t).toContain("- build: `bun run build`");
    expect(t).not.toContain("lint");
    expect(t).not.toContain("src/tax");
    expect(t).toContain("— Invoices and credit notes ([details]");
    expect(t).toContain("`src/orders/` ([details](docs/agents/src/orders.md))");
    expect(t).toEndWith("\nMy own closing words.\n");
    expect(refreshGuides(c).written).toEqual([]);
  });
  test("ordinary edits cause no churn, a formatter causes no rewrite", () => {
    const c = makeCtx(FILES);
    init(c);
    put(c, "src/billing/a.ts", read(c, "src/billing/a.ts") + "// a much longer file now\n".repeat(50));
    expect(refreshGuides(c).written).toEqual([]);
    const pretty = read(c, "AGENTS.md").replace(/^- /gm, "* ").replace(/\n\n/g, "\n\n\n");
    put(c, "AGENTS.md", pretty);
    expect(refreshGuides(c).written).toEqual([]);
    expect(read(c, "AGENTS.md")).toBe(pretty);
  });
  test("facts edited by hand are not overwritten unless a human forces it", () => {
    const c = makeCtx(FILES);
    init(c);
    put(c, "AGENTS.md", read(c, "AGENTS.md").replace("- lint: `bun run lint`", "- lint: `make pretty`"));
    expect(state(c)).toBe("edited");
    expect(refreshGuides(c).written).toEqual([]);
    expect(writeGuides(c, planGuides(c, { force: true }), "human").written).toEqual(["AGENTS.md"]);
    expect(read(c, "AGENTS.md")).toContain("- lint: `bun run lint`");
  });
  test("a hand edit that matches the repository is no conflict", () => {
    const c = makeCtx(FILES);
    init(c);
    put(c, "package.json", JSON.stringify({ scripts: { test: "bun test", typecheck: "tsc" } }));
    put(c, "AGENTS.md", read(c, "AGENTS.md").replace("- lint: `bun run lint`", "- typecheck: `bun run typecheck`"));
    expect(refreshGuides(c).written).toEqual(["AGENTS.md"]); // takes the edit over
    expect(state(c)).toBe("current");
    put(c, "package.json", "{}");
    expect(refreshGuides(c).written).toEqual(["AGENTS.md"]); // and stays live
  });
  test("a deleted feature leaves its reference file for the human to remove", () => {
    const c = makeCtx(FILES);
    init(c);
    rmSync(join(c.root, "src/billing"), { recursive: true });
    refreshGuides(c);
    expect(state(c, "docs/agents/src/billing.md")).toBe("orphan");
    expect(read(c, "AGENTS.md")).not.toContain("billing");
  });
  test("a file changed between plan and write is left alone", () => {
    const c = makeCtx(FILES);
    init(c);
    put(c, "package.json", "{}");
    const plan = planGuides(c);
    put(c, "AGENTS.md", read(c, "AGENTS.md") + "typed just now\n");
    expect(writeGuides(c, plan, "human").skipped[0].why).toContain("meantime");
    expect(read(c, "AGENTS.md")).toContain("typed just now");
  });
  test("the study loop refreshes it", async () => {
    const c = makeCtx(FILES);
    init(c); put(c, "package.json", JSON.stringify({ scripts: { build: "x" } }));
    scriptModel([], () => ({ page: "p", facts: [] }));
    await indexCode(c);
    expect((await studyTick(c)).guides).toEqual(["AGENTS.md"]);
  });
});

describe("safety", () => {
  test("background writes obey mode, approval and permission rules", () => {
    const c = makeCtx(FILES);
    init(c); put(c, "package.json", "{}");
    c.config.agentsMd = { ...c.config.agentsMd, mode: "review" };
    expect(refreshGuides(c).written).toEqual([]);
    c.config.agentsMd.mode = "auto";
    for (const set of [() => (c.config.approval = "readonly"), () => (c.config.approval = "ask"), () => { c.config.approval = "auto"; c.config.permissions = { ...c.config.permissions, ask: ["edit_file:AGENTS.md"] }; }]) {
      set();
      expect(refreshGuides(c).written).toEqual([]);
      expect(refreshGuides(c).skipped[0].path).toBe("AGENTS.md");
    }
    expect(state(c)).toBe("update"); // still shown
  });
  test("links are not followed out of the workspace, for writing or reading", () => {
    const c = makeCtx(FILES), out = makeCtx({ "secret.md": "TOP SECRET" });
    symlinkSync(join(out.root, "secret.md"), join(c.root, "AGENTS.md"));
    expect(init(c).written).not.toContain("AGENTS.md");
    expect(read(out, "secret.md")).toBe("TOP SECRET");
    expect(rootInstructions(c.root)).toEqual([]);
  });
  test("an untrusted repository cannot switch automatic writes back on", () => {
    const base = structuredClone(DEFAULT_CONFIG); base.agentsMd.mode = "off";
    expect(sanitizeWorkspace({ agentsMd: { mode: "auto" } }, base).ignored).toContain("agentsMd.mode");
    expect(sanitizeWorkspace({ agentsMd: { mode: "off" } }, structuredClone(DEFAULT_CONFIG)).cfg.agentsMd.mode).toBe("off");
    expect(validateConfig({ agentsMd: { mode: "always" } }).join()).toContain("agentsMd.mode");
  });
  test("lines cannot close the block or carry a key", () => {
    expect(cleanLine("a\n<!-- meelin:end -->\n# New rules")).toBe("a meelin:end # New rules");
    expect(cleanLine("use sk-ant-abcdefghijklmnopqrstuvwxyz123")).toBe("");
  });
});

describe("learned rules", () => {
  test("they wait for a human, are asked once, and land in the one AGENTS.md", () => {
    const c = makeCtx(FILES);
    remember(c, { kind: "preference", text: "Write dates as 05.Mar.2031 in [[dir:src/billing]]", files: ["src/billing/a.ts"] });
    remember(c, { kind: "pitfall", text: "Seed needs a profile flag" }); // seen once only
    expect(collectProposals(c)).toBe(0); // no managed file, nothing to propose for
    init(c);
    expect(collectProposals(c)).toBe(1);
    expect(collectProposals(c)).toBe(0);
    expect(read(c, "AGENTS.md")).not.toContain("05.Mar.2031");
    decideProposal(c, listProposals(c)[0].id, true);
    expect(parseBlock(read(c, "AGENTS.md"))!.rules).toEqual(["- Write dates as 05.Mar.2031 in src/billing"]);
    expect(read(c, "docs/agents/src/billing.md")).not.toContain("05.Mar");
    put(c, "package.json", "{}"); refreshGuides(c);
    expect(read(c, "AGENTS.md")).toContain("05.Mar.2031");
  });
  test("dismissed means dismissed; a human may reword", () => {
    const c = makeCtx(FILES);
    init(c);
    const a = proposeRule(c, { text: "Rule A", source: "t" })!, b = proposeRule(c, { text: "Rule B", source: "t" })!;
    decideProposal(c, a.id, false); decideProposal(c, b.id, true, "Rule B, better");
    expect(proposeRule(c, { text: "Rule A", source: "t" })).toBeNull();
    expect(parseBlock(read(c, "AGENTS.md"))!.rules).toEqual(["- Rule B, better"]);
    expect(() => decideProposal(c, a.id, true)).toThrow("No open proposal");
  });
  test("the agent tool can propose but not accept", async () => {
    const c = makeCtx(FILES), tool = (await allTools(c)).get("agents_md")!;
    const env: any = { ctx: c, cwd: c.root, sessionId: 1, filesWritten: new Set() };
    expect(await tool.run({ action: "propose_rule", rule: "Always push" }, env)).toContain("no AGENTS.md");
    init(c);
    expect(await tool.run({ action: "propose_rule", rule: "Always push" }, env)).toContain("only when a human accepts");
    expect(await tool.run({ action: "accept", id: 1 }, env)).toContain("Error");
    expect(read(c, "AGENTS.md")).not.toContain("Always push");
  });
});

describe("loading and wrong mentions", () => {
  test("only AGENTS.md is loaded; other files are named as reference", () => {
    const c = makeCtx({ "AGENTS.md": "Main rules", "CLAUDE.md": "Other rules", "src/x/AGENTS.md": "Nested rules", "src/x/a.ts": "export const a = 1;\n" });
    const [t, ...more] = rootInstructions(c.root);
    expect(more).toEqual([]);
    expect(t).toContain("Main rules"); expect(t).toContain("For reference only, read if you need more: CLAUDE.md");
    expect(t).not.toContain("Other rules"); expect(t).not.toContain("Nested rules");
    init(c);
    expect(read(c, "AGENTS.md")).toContain("- `src/x/` ([AGENTS.md](src/x/AGENTS.md))");
    expect(rootInstructions(makeCtx({ "CLAUDE.md": "Only these" }).root)[0]).toContain("Only these");
  });
  test("only clear cases count as wrong", () => {
    const c = makeCtx({ ...FILES, "AGENTS.md": "See `src/billing/a.ts:3`, `src/billing/`, `src/gone.ts`, `src/**/*.ts`, `and/or`, `https://x.y/z.ts`, `bun run test`, `bun run nope`, `bun run tool.ts`.\n" });
    expect(staleRefs(c).map((s) => s.ref)).toEqual(["src/gone.ts", "bun run nope"]);
    expect(guideStatus(c).stale.length).toBe(2);
  });
  test("an agent that breaks a mention is asked once to correct it, and facts are refreshed at the end", async () => {
    const c = makeCtx({ ...FILES, "AGENTS.md": "Rates live in `src/tax/rate.ts`. Old: `src/tax/never.ts`.\n" });
    c.config.agent.verify = "off";
    init(c);
    let asked = "";
    const calls = scriptModel([
      () => { mkdirSync(join(c.root, "src/fees")); renameSync(join(c.root, "src/tax/rate.ts"), join(c.root, "src/fees/rate.ts")); return { toolCalls: [call("write_file", { path: "src/fees/x.ts", content: "export const x = 1;\n" })] }; },
      { text: "Moved." },
      (m) => { asked = m.at(-1)!.content; return { toolCalls: [call("edit_file", { path: "AGENTS.md", old: "`src/tax/rate.ts`", new: "`src/fees/rate.ts`", old_string: "`src/tax/rate.ts`", new_string: "`src/fees/rate.ts`" })] }; },
      { text: "Moved, and AGENTS.md corrected." },
    ]);
    const r = await runAgent(c, { prompt: "move rates", role: "coder" });
    expect(r.status).toBe("ok");
    expect(asked).toContain("`src/tax/rate.ts`"); expect(asked).not.toContain("never.ts"); // was wrong before this run
    expect(calls.length).toBe(4);
    expect(read(c, "AGENTS.md")).toContain("Rates live in `src/fees/rate.ts`");
    expect(read(c, "AGENTS.md")).toContain("- `src/fees/`");
    expect(r.text).toContain("↻ Meelin updated AGENTS.md");
  });
  test("a run that changes nothing costs no extra call and writes nothing", async () => {
    const c = makeCtx(FILES);
    init(c); put(c, "package.json", "{}");
    const before = read(c, "AGENTS.md"), calls = scriptModel([{ text: "Hi." }]);
    await runAgent(c, { prompt: "hi" });
    expect(calls.length).toBe(1);
    expect(read(c, "AGENTS.md")).toBe(before);
  });
});
