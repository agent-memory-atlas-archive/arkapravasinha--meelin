/** Saved conversations. Each run of a chat records the whole conversation so far, so the newest run of a thread is the chat. */
import type { Ctx } from "./config";
import { openDb } from "./db";
import { readPicture } from "./picture";
import type { Msg } from "./providers";

export interface ChatInfo { thread: string; title: string; runs: number; last: number; model: string; sessionId: number }

export function listChats(ctx: Ctx, limit = 30): ChatInfo[] {
  return openDb(ctx).query(`SELECT s.thread, (SELECT prompt FROM sessions f WHERE f.thread=s.thread ORDER BY f.id LIMIT 1) title,
    COUNT(*) runs, MAX(s.started_at) last, MAX(s.id) sessionId, (SELECT model FROM sessions l WHERE l.thread=s.thread ORDER BY l.id DESC LIMIT 1) model
    FROM sessions s WHERE s.thread IS NOT NULL GROUP BY s.thread ORDER BY sessionId DESC LIMIT ?`).all(limit) as ChatInfo[];
}

/** Providers reject a tool call without its result, and a result without its call. A run that was cut off can leave both. */
export function repair(msgs: Msg[]): Msg[] {
  const out: Msg[] = [];
  let open = new Map<string, string>();
  const close = () => { for (const [id, name] of open) out.push({ role: "tool", tool_call_id: id, name, content: "(no result: the run was stopped)" }); open = new Map(); };
  for (const m of msgs) {
    if (m.role === "tool") { if (!open.delete(m.tool_call_id)) continue; out.push(m); continue; }
    close();
    out.push(m);
    if (m.role === "assistant") for (const c of m.tool_calls ?? []) open.set(c.id, c.name);
  }
  close();
  if (out.length && out.at(-1)!.role !== "assistant") out.push({ role: "assistant", content: "(stopped before an answer)" });
  return out;
}

/** `thread` may be a full id, or the number shown in the list (1 = newest). */
export function loadChat(ctx: Ctx, thread?: string): { thread: string; title: string; messages: Msg[] } {
  const all = listChats(ctx, 1000), n = Number(thread);
  const chat = !thread ? all[0] : all.find((c) => c.thread === thread) ?? (Number.isInteger(n) && n > 0 ? all[n - 1] : undefined);
  if (!chat) throw new Error(thread ? `no saved chat "${thread}"` : "no saved chat yet");
  const rows = openDb(ctx).query("SELECT role, content FROM messages WHERE session_id=? ORDER BY id").all(chat.sessionId) as { role: string; content: string }[];
  const at = rows.findLastIndex((r) => r.role === "compact"); // the conversation was summarized here: this row is what replaced it
  const messages: Msg[] = [...(at >= 0 ? JSON.parse(rows[at].content) : []), ...rows.slice(at + 1).map((r) => JSON.parse(r.content))];
  // The model sees the newest pictures again, so that questions about them can go on.
  let room = 6;
  for (const m of messages.toReversed()) if (m.role === "user" && m.pictures?.length) {
    const images = m.pictures.slice(0, room).map((n) => readPicture(ctx, n)?.toString("base64")).filter((b): b is string => !!b);
    room -= images.length;
    if (images.length) m.images = images;
  }
  return { thread: chat.thread, title: chat.title, messages: repair(messages) };
}
