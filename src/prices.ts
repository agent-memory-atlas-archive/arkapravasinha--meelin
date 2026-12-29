/** What models cost and how much they take. Prices come from the public list at models.dev; your own numbers win. */
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globalDir, type Ctx } from "./config";
import type { ChatResult, ModelRef } from "./providers";

/** US dollars per million tokens. */
export interface Price { in: number; out: number; cached?: number; cacheWrite?: number; context?: number }
const SOURCE = "https://models.dev/api.json", MAX_AGE = 7 * 86_400_000;
/** Our provider names → theirs. */
const THEIRS: Record<string, string> = { gemini: "google", "vertex-gemini": "google-vertex", "vertex-claude": "google-vertex-anthropic", bedrock: "amazon-bedrock", together: "togetherai", fireworks: "fireworks-ai" };
const LOCAL = new Set(["ollama", "lmstudio", "vllm"]);
const file = () => join(globalDir(), "prices.json");
let list: { at: number; prices: Record<string, Price> } | null = null, asked = 0;

/** Keep what we need of the big list. */
export function slim(all: any, providers: string[]): Record<string, Price> {
  const out: Record<string, Price> = {};
  for (const p of providers) for (const [id, m] of Object.entries<any>(all?.[THEIRS[p] ?? p]?.models ?? {})) {
    const c = m.cost ?? {};
    if (typeof c.input !== "number" && !m.limit?.context) continue;
    out[`${p}/${id}`] = { in: c.input ?? NaN, out: c.output ?? NaN, cached: c.cache_read, cacheWrite: c.cache_write, context: m.limit?.context };
  }
  return out;
}

function read() {
  if (list) return list;
  try { if (existsSync(file())) { list = { at: statSync(file()).mtimeMs, prices: JSON.parse(readFileSync(file(), "utf8")) }; } } catch {}
  return list;
}

/** Get the list when it is missing or a week old. Sends nothing about you or your code. */
export async function refreshPrices(ctx: Ctx, force = false): Promise<boolean> {
  if (ctx.config.spend.priceList === "off") return false;
  const have = read();
  if (!force && ((have && Date.now() - have.at < MAX_AGE) || Date.now() - asked < 3600_000)) return false;
  asked = Date.now();
  try {
    const { PRESETS } = await import("./presets");
    const prices = slim(await (await fetch(SOURCE, { signal: AbortSignal.timeout(20_000) })).json(), Object.keys(PRESETS));
    if (!Object.keys(prices).length) return false;
    writeFileSync(file(), JSON.stringify(prices));
    list = { at: Date.now(), prices };
    return true;
  } catch { return false; }
}

export function modelInfo(ctx: Ctx, m: Pick<ModelRef, "provider" | "model">): Price | null {
  const ref = `${m.provider}/${m.model}`, own = ctx.config.spend.prices?.[ref], known = read()?.prices[ref];
  const p = own || known ? ({ ...known, ...own } as Price) : null;
  return p ?? (LOCAL.has(m.provider) ? { in: 0, out: 0 } : null);
}

/** Dollars, or null when the price is not known. */
export function costOf(p: Price | null, u: ChatResult["usage"]): number | null {
  if (!p || !Number.isFinite(p.in ?? NaN) || !Number.isFinite(p.out ?? NaN)) return null;
  const cached = u.cached ?? 0, write = u.cacheWrite ?? 0, fresh = Math.max(0, u.in - cached - write);
  return (fresh * p.in + cached * (p.cached ?? p.in) + write * (p.cacheWrite ?? p.in) + u.out * p.out) / 1e6;
}

export const money = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
