import { describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx } from "./helpers";
import { reloadCtx, trustWorkspace, type Ctx } from "../src/config";
import { brainPath, openDb, onEvent, emit } from "../src/db";
import { remember, recall, searchBrains, shareMemory, connectedBrains, listSharedBrains } from "../src/brain";
import { registerWorkspace, moveBrain, setBrainConnection, listWorkspaces } from "../src/workspaces";
import { createTask } from "../src/tasks";
import { startServer } from "../src/server";

/** A trusted workspace registered under a unique name. */
function ws(name: string, trusted = true): Ctx {
  const ctx = makeCtx();
  registerWorkspace(ctx.root, name);
  if (trusted) { trustWorkspace(ctx.root, true); reloadCtx(ctx); }
  return ctx;
}
const uniq = (p: string) => `${p}-${Math.random().toString(36).slice(2, 7)}`;

describe("brain placement", () => {
  test("brain.home=global keeps learning outside the repo; move copies it there", async () => {
    const ctx = ws(uniq("mv"));
    remember(ctx, { kind: "pitfall", text: "flaky retry loop in the payments webhook handler" });
    const before = brainPath(ctx);
    expect(before.startsWith(ctx.root)).toBe(true);
    const r = await moveBrain(ctx, "global");
    expect(r.moved).toBe(true);
    expect(ctx.config.brain.home).toBe("global");
    expect(brainPath(ctx).startsWith(ctx.root)).toBe(false);
    expect(existsSync(before)).toBe(false); // old file renamed, not left in place
    expect(recall(ctx, "payments webhook retry").some((m) => m.text.includes("payments webhook"))).toBe(true);
    expect((await moveBrain(ctx, "global")).moved).toBe(false);
  });
});

describe("connected brains", () => {
  test("a trusted workspace searches another workspace's brain read-only", async () => {
    const b = ws(uniq("svc-b"));
    const { id } = remember(b, { kind: "lesson", text: "the ledger service rounds currency with banker's rounding" });
    const a = ws(uniq("app-a"));
    const name = listWorkspaces().find((w) => w.root === b.root)!.name;
    await setBrainConnection(a, name, true);
    expect(a.config.brain.connect).toContain(name);
    const hits = recall(a, "ledger rounding currency");
    const hit = hits.find((m) => m.text.includes("banker's rounding"));
    expect(hit?.scope).toBe("connected");
    expect(hit?.via).toContain(name);
    // read-only: the other workspace's brain is not written to by our recall
    expect((openDb(b).query("SELECT hits FROM memories WHERE id=?").get(id) as any).hits).toBe(0);
  });

  test("an untrusted workspace cannot connect brains", () => {
    const b = ws(uniq("secret-b"));
    remember(b, { kind: "fact", text: "internal hostname for the quartz cluster is qz-int-7" });
    const a = ws(uniq("untrusted-a"), false);
    const name = listWorkspaces().find((w) => w.root === b.root)!.name;
    writeFileSync(join(a.dir, "config.json"), JSON.stringify({ brain: { connect: [name] } }));
    reloadCtx(a);
    expect(a.layers?.ignored).toContain("brain.connect");
    expect(a.config.brain.connect).toEqual([]);
    expect(recall(a, "quartz cluster hostname").some((m) => m.text.includes("qz-int-7"))).toBe(false);
  });

  test("shared @brains: share from one workspace, find from another", async () => {
    const team = `@${uniq("team")}`;
    const a = ws(uniq("web-a"));
    const { id } = remember(a, { kind: "preference", text: "use zod schemas at every API boundary for the storefront" });
    const r = shareMemory(a, id, team);
    expect(r.created).toBe(true);
    expect(listSharedBrains(a)).toContain(team);
    const c = ws(uniq("web-c"));
    await setBrainConnection(c, team, true);
    expect(connectedBrains(c).find((x) => x.label === team)?.writable).toBe(true);
    expect(recall(c, "zod schemas API boundary").some((m) => m.text.includes("zod") && m.scope === "connected")).toBe(true);
    expect(() => shareMemory(a, id, "@../../etc")).toThrow();
  });

  test("searchAlways=false keeps connected brains out of every turn, but explicit brain search still sees them", async () => {
    const b = ws(uniq("lib-b"));
    remember(b, { kind: "lesson", text: "the tokenizer cache must be invalidated after vocab migrations" });
    const a = ws(uniq("lib-a"));
    await setBrainConnection(a, listWorkspaces().find((w) => w.root === b.root)!.name, true);
    a.config.brain.searchAlways = false;
    expect(recall(a, "tokenizer cache vocab").some((m) => m.text.includes("tokenizer cache"))).toBe(false);
    expect(searchBrains(a, "tokenizer cache vocab").some((m) => m.text.includes("tokenizer cache"))).toBe(true);
  });
});

describe("serve modes", () => {
  test("events carry their workspace so one process can route them", () => {
    const a = ws(uniq("ev-a"));
    const got: any[] = [];
    const off = onEvent((e) => got.push(e));
    emit(openDb(a), "probe", {});
    off();
    expect(got.at(-1).src).toBe(brainPath(a));
  });

  test("global serve: one dashboard, per-workspace boards, only registered workspaces addressable", async () => {
    const a = ws(uniq("g-a")), b = ws(uniq("g-b"));
    createTask(a, { title: "only in A" });
    createTask(b, { title: "only in B" });
    const s = startServer(a, { port: 47_000 + Math.floor(Math.random() * 1000), workers: false, background: false, global: true });
    try {
      const base = s.url.split("?")[0], token = new URL(s.url).searchParams.get("token");
      const get = (p: string) => fetch(base + p.replace(/^\//, ""), { headers: { authorization: `Bearer ${token}` } });
      const w = await (await get("/api/workspaces")).json();
      expect(w.mode).toBe("global");
      const idOf = (c: Ctx) => w.workspaces.find((x: any) => x.root === c.root).id;
      const ta = await (await get(`/api/tasks?ws=${idOf(a)}`)).json();
      const tb = await (await get(`/api/tasks?ws=${idOf(b)}`)).json();
      expect(ta.map((t: any) => t.title)).toContain("only in A");
      expect(ta.map((t: any) => t.title)).not.toContain("only in B");
      expect(tb.map((t: any) => t.title)).toContain("only in B");
      expect((await get(`/api/tasks?ws=${encodeURIComponent("/etc")}`)).status).toBe(400);
    } finally { s.stop(); }
  });

  test("local serve: one workspace", async () => {
    const a = ws(uniq("l-a"));
    const s = startServer(a, { port: 48_000 + Math.floor(Math.random() * 1000), workers: false, background: false });
    try {
      const base = s.url.split("?")[0], token = new URL(s.url).searchParams.get("token");
      const w = await (await fetch(base + "api/workspaces", { headers: { authorization: `Bearer ${token}` } })).json();
      expect(w.mode).toBe("local");
      expect(w.workspaces.length).toBe(1);
    } finally { s.stop(); }
  });
});
