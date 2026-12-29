/** Web search through an engine the user chose: Brave or Tavily (with a key), or a SearXNG server of their own. */
import type { Ctx } from "./config";

export interface WebHit { title: string; url: string; text: string }
const KEY: Record<string, string> = { brave: "BRAVE_API_KEY", tavily: "TAVILY_API_KEY" };

/** The chosen engine, or the one whose key is set. Null: no web search. */
export function webEngine(ctx: Ctx): { engine: "brave" | "tavily" | "searxng"; key?: string; url?: string } | null {
  const w = ctx.config.web, engine = w.engine ?? (process.env.BRAVE_API_KEY ? "brave" : process.env.TAVILY_API_KEY ? "tavily" : null);
  if (!engine) return null;
  if (engine === "searxng") return w.url ? { engine, url: w.url.replace(/\/$/, "") } : null;
  const key = process.env[w.keyEnv ?? KEY[engine]];
  return key ? { engine, key, url: w.url?.replace(/\/$/, "") } : null;
}

export async function webSearch(ctx: Ctx, query: string, k = 6): Promise<WebHit[]> {
  const e = webEngine(ctx);
  if (!e) throw new Error("web search is not set up. The user can set BRAVE_API_KEY or TAVILY_API_KEY, or web.engine searxng with web.url");
  const signal = AbortSignal.timeout(20_000), q = encodeURIComponent(query);
  const res = e.engine === "brave" ? await fetch(`${e.url ?? "https://api.search.brave.com"}/res/v1/web/search?q=${q}&count=${k}`, { headers: { accept: "application/json", "x-subscription-token": e.key! }, signal })
    : e.engine === "tavily" ? await fetch(`${e.url ?? "https://api.tavily.com"}/search`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${e.key}` }, body: JSON.stringify({ query, max_results: k }), signal })
    : await fetch(`${e.url}/search?q=${q}&format=json`, { signal });
  if (!res.ok) throw new Error(`${e.engine} answered ${res.status}${e.engine === "searxng" && res.status === 403 ? " (allow the json format in its settings.yml)" : ""}`);
  const d: any = await res.json(), list: any[] = d.web?.results ?? d.results ?? [];
  const plain = (s: any) => String(s ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  return list.slice(0, k).map((r) => ({ title: plain(r.title), url: String(r.url ?? ""), text: plain(r.description ?? r.content).slice(0, 500) }));
}
