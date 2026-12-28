/**
 * Email: reads a folder of .eml files and/or .mbox files (Gmail Takeout, Thunderbird, Apple Mail export,
 * or a mirror kept by mbsync/offlineimap). Incremental by Message-ID + content hash.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Ctx } from "../config";
import { upsertDoc, type SyncResult } from "./index";

function decodeQP(s: string) {
  return s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
function decodeWord(s: string) {
  return s.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, _cs, enc, txt) =>
    enc.toUpperCase() === "B" ? Buffer.from(txt, "base64").toString("utf8") : decodeQP(txt.replace(/_/g, " ")));
}

export function parseEml(raw: string) {
  const split = raw.search(/\r?\n\r?\n/);
  const headText = split > 0 ? raw.slice(0, split) : raw;
  let body = split > 0 ? raw.slice(split).trim() : "";
  const headers: Record<string, string> = {};
  for (const line of headText.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).toLowerCase()] = decodeWord(line.slice(i + 1).trim());
  }
  const ct = headers["content-type"] ?? "";
  const boundary = ct.match(/boundary="?([^";]+)"?/i)?.[1];
  if (boundary) {
    const parts = body.split(`--${boundary}`);
    const plain = parts.find((p) => /content-type:\s*text\/plain/i.test(p)) ?? parts.find((p) => /content-type:\s*text\/html/i.test(p)) ?? "";
    const pi = plain.search(/\r?\n\r?\n/);
    const ph = plain.slice(0, pi);
    body = plain.slice(pi).trim();
    if (/base64/i.test(ph)) body = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    else if (/quoted-printable/i.test(ph)) body = decodeQP(body);
    if (/text\/html/i.test(ph)) body = body.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  } else if (/quoted-printable/i.test(headers["content-transfer-encoding"] ?? "")) body = decodeQP(body);
  else if (/base64/i.test(headers["content-transfer-encoding"] ?? "")) body = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  // drop quoted replies to keep signal high
  body = body.split(/\r?\n/).filter((l) => !l.startsWith(">")).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { id: headers["message-id"] ?? "", subject: headers.subject ?? "(no subject)", from: headers.from ?? "", to: headers.to ?? "", date: headers.date ?? "", body };
}

export async function syncEmail(ctx: Ctx): Promise<SyncResult> {
  const dir = resolve(ctx.root, ctx.config.connectors.email!.dir);
  let added = 0, updated = 0;
  const ingest = (raw: string, fallbackId: string) => {
    const m = parseEml(raw);
    if (!m.body) return;
    const r = upsertDoc(ctx, {
      kind: "email", source: m.id || fallbackId, title: m.subject,
      body: `From: ${m.from}\nTo: ${m.to}\nDate: ${m.date}\n\n${m.body.slice(0, 20_000)}`, meta: { from: m.from, date: m.date },
    });
    if (r === "added") added++; else if (r === "updated") updated++;
  };
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".eml")) ingest(readFileSync(p, "utf8"), p);
      else if (e.name.endsWith(".mbox") && statSync(p).size < 500 * 1024 * 1024) {
        readFileSync(p, "utf8").split(/^From .*$/m).forEach((raw, i) => raw.trim() && ingest(raw.trim(), `${p}#${i}`));
      }
    }
  };
  walk(dir);
  return { name: "email", added, updated };
}
