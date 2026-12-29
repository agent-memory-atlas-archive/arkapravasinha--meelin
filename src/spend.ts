/** What this workspace spends on models, per day, and the limit on it. Every model call goes through here, learning included. */
import type { Ctx } from "./config";
import { emit, openDb } from "./db";
import { costOf, modelInfo, money, refreshPrices } from "./prices";
import type { ChatResult, ModelRef } from "./providers";

export class SpendLimit extends Error {}
export const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export interface DaySpend { day: string; model: string; cost: number; tokens_in: number; tokens_out: number; calls: number; unpriced: number }
export const spendRows = (ctx: Ctx, days = 30) => openDb(ctx).query("SELECT * FROM spend WHERE day >= date('now','localtime',?) ORDER BY day DESC, cost DESC").all(`-${days - 1} days`) as DaySpend[];
export const spentToday = (ctx: Ctx) => (openDb(ctx).query("SELECT COALESCE(SUM(cost),0) c FROM spend WHERE day=?").get(today()) as any).c as number;

export function beforeCall(ctx: Ctx) {
  refreshPrices(ctx).catch(() => {});
  const max = ctx.config.spend.perDay;
  if (max == null) return;
  const spent = spentToday(ctx);
  if (spent >= max) throw new SpendLimit(`Today's spending limit is reached: ${money(spent)} of ${money(max)}. Raise it with: meelin config set spend.perDay <dollars>`);
}

const told = new Set<string>();
export function afterCall(ctx: Ctx, m: ModelRef, u: ChatResult["usage"]): number | null {
  const cost = costOf(modelInfo(ctx, m), u), ref = `${m.provider}/${m.model}`, db = openDb(ctx);
  db.query(`INSERT INTO spend(day, model, cost, tokens_in, tokens_out, calls, unpriced) VALUES (?,?,?,?,?,1,?)
    ON CONFLICT(day, model) DO UPDATE SET cost=cost+excluded.cost, tokens_in=tokens_in+excluded.tokens_in, tokens_out=tokens_out+excluded.tokens_out, calls=calls+1, unpriced=unpriced+excluded.unpriced`)
    .run(today(), ref, cost ?? 0, u.in, u.out, cost === null ? 1 : 0);
  if (cost === null && (ctx.config.spend.perDay != null || ctx.config.spend.perRun != null) && !told.has(ref)) {
    told.add(ref);
    emit(db, "spend.unpriced", { model: ref, note: `The price of ${ref} is not known, so the spending limit does not count it. Set spend.prices["${ref}"].` });
  }
  return cost;
}
