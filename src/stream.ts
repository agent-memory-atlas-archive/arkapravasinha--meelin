/** Streamed model replies: reads server-sent events and builds the same object the provider would have sent in one piece. */

export type Delta =
  | { kind: "text"; text: string }
  | { kind: "thinking" }
  /** The connection dropped and the reply starts again: forget the text so far. */
  | { kind: "restart" };
export type OnDelta = (d: Delta) => void;

/** The provider reported a failure inside the stream. */
export class StreamError extends Error { constructor(public status: number, message: string) { super(message); } }

export interface Builder { add(event: any): void; /** Whole reply, or null when the stream ended too early. */ result(): any }

/** Feed every `data:` line of an event stream to the builder. */
export async function readEvents(body: AsyncIterable<Uint8Array>, b: Builder): Promise<any> {
  const dec = new TextDecoder();
  let buf = "";
  const take = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data) return;
    b.add(data === "[DONE]" ? data : JSON.parse(data));
  };
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop()!;
    lines.forEach(take);
  }
  if (buf) take(buf);
  return b.result();
}

/** Passes text on without <think>…</think> and without the blank start of the reply, even when a tag is split over chunks. */
export function visibleText(out: (s: string) => void) {
  let held = "", inside = false, started = false;
  const partial = (s: string, tag: string) => { for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) if (tag.startsWith(s.slice(-n))) return n; return 0; };
  const say = (s: string) => { if (!started) s = s.trimStart(); if (s) { started = true; out(s); } };
  return {
    add(s: string) {
      held += s;
      for (;;) {
        const tag = inside ? "</think>" : "<think>", at = held.indexOf(tag);
        if (at >= 0) {
          if (!inside) say(held.slice(0, at));
          held = held.slice(at + tag.length);
          if (inside) held = held.trimStart();
          inside = !inside;
          continue;
        }
        const keep = partial(held, tag);
        if (!inside) say(held.slice(0, held.length - keep));
        held = keep ? held.slice(-keep) : "";
        return;
      }
    },
    end() { if (!inside) say(held); held = ""; },
  };
}

export function openAIBuilder(on: OnDelta): Builder {
  const message: any = { role: "assistant", content: "", tool_calls: [] };
  const text = visibleText((t) => on({ kind: "text", text: t }));
  let usage: any, finish = "", done = false;
  const slots = new Map<number, any>(); // index → the call it is about now
  return {
    add(e) {
      if (e === "[DONE]") { done = true; return; }
      if (e.error) throw new StreamError(Number(e.error.code ?? e.error.status) || 502, String(e.error.message ?? JSON.stringify(e.error)));
      if (e.usage) usage = e.usage;
      const choice = e.choices?.[0];
      if (!choice) return;
      const d = choice.delta ?? choice.message ?? {};
      if (d.reasoning || d.reasoning_content) on({ kind: "thinking" });
      if (d.content) { message.content += d.content; text.add(d.content); }
      for (const c of d.tool_calls ?? []) {
        // Servers differ: some leave out the index, some send several whole calls that all say index 0.
        const i = c.index ?? (c.id ? message.tool_calls.length : message.tool_calls.length - 1);
        let call = slots.get(i);
        if (!call || (c.id && call.id && c.id !== call.id && c.function?.name)) {
          call = { id: "", function: { name: "", arguments: "" } };
          slots.set(i, call); message.tool_calls.push(call);
        }
        if (c.id) call.id = c.id;
        if (c.function?.name) call.function.name = c.function.name;
        const a = c.function?.arguments;
        if (a != null) call.function.arguments = typeof a === "object" ? a : call.function.arguments + a;
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    },
    result() { text.end(); return done || finish ? { choices: [{ message, finish_reason: finish }], usage } : null; },
  };
}

export function anthropicBuilder(on: OnDelta): Builder {
  const content: any[] = [], json: string[] = [];
  let usage: any = {}, stop: string | null = null, done = false;
  const merge = (u: any) => { for (const [k, v] of Object.entries(u ?? {})) if (v != null) usage[k] = v; }; // counts are cumulative
  return {
    add(e) {
      if (e.type === "error") throw new StreamError(/overloaded/.test(e.error?.type) ? 529 : /rate_limit/.test(e.error?.type) ? 429 : 500, String(e.error?.message ?? "stream error"));
      if (e.type === "message_start") merge(e.message?.usage);
      else if (e.type === "content_block_start") {
        content[e.index] = { ...e.content_block };
        if (e.content_block.type === "text" && e.content_block.text) on({ kind: "text", text: e.content_block.text });
      } else if (e.type === "content_block_delta") {
        const block = content[e.index], d = e.delta;
        if (d.type === "text_delta") { block.text += d.text; if (d.text) on({ kind: "text", text: d.text }); }
        else if (d.type === "input_json_delta") json[e.index] = (json[e.index] ?? "") + d.partial_json;
        else if (d.type === "thinking_delta") on({ kind: "thinking" });
      } else if (e.type === "message_delta") { merge(e.usage); stop = e.delta?.stop_reason ?? stop; }
      else if (e.type === "message_stop") done = true;
    },
    // A tool's input stays text here: the caller parses it and refuses a call that did not arrive whole.
    result() { if (!done) return null; json.forEach((s, i) => { if (s && content[i]) content[i].input = s; }); return { content: content.filter(Boolean), stop_reason: stop, usage }; },
  };
}
