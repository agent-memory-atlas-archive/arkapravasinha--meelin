import type { Ctx } from "../config";
import { createTask, getTask, updateTask } from "../tasks";
import { openDb } from "../db";
import { upsertDoc, cursor, setCursor, type SyncResult } from "./index";

/** Atlassian Document Format → plain text. */
export function adfToText(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") return node.attrs?.text ?? "@user";
  const inner = (node.content ?? []).map(adfToText).join("");
  if (["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(node.type)) return inner + "\n";
  return inner;
}

const STATUS_MAP: Record<string, string> = { "to do": "todo", open: "todo", backlog: "backlog", "in progress": "in_progress", "in review": "review", done: "done", closed: "done", resolved: "done" };

export async function syncJira(ctx: Ctx): Promise<SyncResult> {
  const cfg = ctx.config.connectors.jira!;
  const email = process.env[cfg.emailEnv], token = process.env[cfg.tokenEnv];
  if (!email || !token) throw new Error(`Set $${cfg.emailEnv} and $${cfg.tokenEnv}`);
  const auth = "Basic " + Buffer.from(`${email}:${token}`).toString("base64");
  const since = cursor(ctx, "jira"); // "yyyy-MM-dd HH:mm"
  const jql = since ? `(${cfg.jql}) AND updated >= "${since}" ORDER BY updated ASC` : `(${cfg.jql}) ORDER BY updated ASC`;
  let added = 0, updated = 0, tasks = 0, next: string | undefined;
  let newest = since;
  do {
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/rest/api/3/search/jql`, {
      method: "POST",
      headers: { authorization: auth, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ jql, maxResults: 100, nextPageToken: next, fields: ["summary", "description", "status", "priority", "labels", "assignee", "updated", "comment", "issuetype", "parent"] }),
    });
    if (!res.ok) throw new Error(`Jira ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data: any = await res.json();
    for (const is of data.issues ?? []) {
      const f = is.fields;
      const comments = (f.comment?.comments ?? []).map((c: any) => `${c.author?.displayName ?? "?"}: ${adfToText(c.body).trim()}`).join("\n");
      const body = `${f.issuetype?.name ?? ""} · ${f.status?.name ?? ""} · ${f.priority?.name ?? ""} · ${f.assignee?.displayName ?? "unassigned"}\n\n${adfToText(f.description).trim()}${comments ? `\n\nComments:\n${comments}` : ""}`;
      const r = upsertDoc(ctx, { kind: "jira", source: is.key, title: `${is.key}: ${f.summary}`, body, meta: { url: `${cfg.baseUrl}/browse/${is.key}`, status: f.status?.name } });
      if (r === "added") added++; else if (r === "updated") updated++;
      if (cfg.importTasks) {
        const st = STATUS_MAP[(f.status?.name ?? "").toLowerCase()] ?? "backlog";
        const t = createTask(ctx, {
          title: `${is.key}: ${f.summary}`, body: `${adfToText(f.description).trim()}\n\n[Jira ${is.key}](${cfg.baseUrl}/browse/${is.key})`,
          status: st === "todo" ? "backlog" : (st as any), // never auto-run imported work without a human moving it to todo
          priority: ({ Highest: 0, High: 1, Medium: 2, Low: 3, Lowest: 3 } as any)[f.priority?.name] ?? 2,
          labels: ["jira", ...(f.labels ?? [])], source: "jira", external_ref: is.key,
        });
        const cur = getTask(ctx, t.id)!;
        if (cur.title !== `${is.key}: ${f.summary}`) updateTask(ctx, t.id, { title: `${is.key}: ${f.summary}` });
        tasks++;
      }
      const u = (f.updated as string)?.slice(0, 16).replace("T", " ");
      if (u && (!newest || u > newest)) newest = u;
    }
    next = data.nextPageToken;
  } while (next);
  if (newest) setCursor(ctx, "jira", newest);
  void openDb;
  return { name: "jira", added, updated, tasks };
}
