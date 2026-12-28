/**
 * Hard suite for `meelin bench --suite hard`: six tasks inside one generated 205-file TypeScript repo.
 *  - Every domain has its own `format`, `round` and `Store.post`, so a name search returns mostly wrong hits.
 *  - The repo's visible tests cover only a few callers: green tests do not mean finished.
 *  - tag "structure": needs who-calls-what. tag "neutral": does not; shows what extra tooling costs.
 * Expected answers are proven with the TypeScript compiler in tests/benchhard.test.ts, never with code_graph.
 * Prompts state every rule that a hidden check enforces, and never name a tool.
 */
import type { EvalCase } from "./eval";

const DOMAINS = ["accounts", "admin", "analytics", "billing", "carts", "catalog", "coupons", "inventory", "loyalty", "notifications", "orders", "partners",
  "payouts", "refunds", "reports", "returns", "reviews", "search", "shipping", "subscriptions", "suppliers", "support", "taxes", "vouchers"];
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
const js = (code: string) => ({ cmd: `bun -e '${code}'` }); // code must not contain single quotes

function domain(d: string, i: number): Record<string, string> {
  const C = cap(d), dir = `src/${d}`;
  return {
    [`${dir}/types.ts`]: `export interface ${C}Row {\n  id: string;\n  cents: number;\n  qty: number;\n  note?: string;\n}\n`,
    [`${dir}/format.ts`]: `/** Display helper for ${d}. */\nexport function format(value: number, unit: string): string {\n  return value.toFixed(${i % 3}) + "${["", " ", "/"][i % 3]}" + unit;\n}\n\nexport function round(n: number): number {\n  return Math.${["floor", "ceil", "trunc"][i % 3]}(n);\n}\n`,
    [`${dir}/store.ts`]: `import type { ${C}Row } from "./types";\n\nexport class ${C}Store {\n  private rows: ${C}Row[] = [];\n\n  post(row: ${C}Row): number {\n    this.rows.push(row);\n    return this.rows.length;\n  }\n\n  all(): ${C}Row[] {\n    return [...this.rows];\n  }\n}\n`,
    [`${dir}/service.ts`]: `import { format, round } from "./format";\nimport { ${C}Store } from "./store";\nimport type { ${C}Row } from "./types";\n\nexport function average${C}(rows: ${C}Row[]): number {\n  if (!rows.length) return 0;\n  return round(rows.reduce((sum, r) => sum + r.cents, 0) / rows.length);\n}\n\nexport function describe${C}(rows: ${C}Row[]): string {\n  return format(average${C}(rows), "avg") + " over " + format(rows.length, "rows");\n}\n\nexport function load${C}(rows: ${C}Row[]): ${C}Store {\n  const store = new ${C}Store();\n  for (const row of rows) store.post(row);\n  return store;\n}\n`,
    [`${dir}/view.ts`]: `import { format } from "./format";\nimport { describe${C}, load${C} } from "./service";\nimport type { ${C}Row } from "./types";\n\nexport function ${d}View(rows: ${C}Row[]): string {\n  const store = load${C}(rows);\n  const lines = store.all().map((r) => r.id + ": " + format(r.qty, "x"));\n  return ["${C}", describe${C}(rows), ...lines].join("\\n");\n}\n`,
    [`${dir}/index.ts`]: `export * from "./types";\nexport * from "./format";\nexport * from "./store";\nexport * from "./service";\nexport * from "./view";\n`,
  };
}

const CORE: Record<string, string> = {
  "README.md": "# Commerce platform\n\nTypeScript, run with Bun. `src/core` is shared code; every other folder in `src` is one domain. Run the tests with `bun test`.\n",
  "tsconfig.json": '{ "compilerOptions": { "target": "ESNext", "module": "ESNext", "moduleResolution": "bundler", "strict": true, "noEmit": true, "skipLibCheck": true, "types": [] }, "include": ["src"] }\n',
  "src/core/money.ts": '/** Formats an amount of minor units, e.g. format(1250, "USD") is "USD 12.50". */\nexport function format(cents: number, currency: string): string {\n  const sign = cents < 0 ? "-" : "";\n  return sign + currency + " " + (Math.abs(cents) / 100).toFixed(2);\n}\n',
  "src/core/rounding.ts": "/** Rounds half away from zero. */\nexport function round(n: number): number {\n  return Math.sign(n) * Math.floor(Math.abs(n) + 0.5);\n}\n",
  "src/core/memo.ts": "/** Caches results per argument. */\nexport function memoize<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {\n  const cache = new Map<unknown, R>();\n  return (...args: A) => {\n    const key = args[0];\n    if (!cache.has(key)) cache.set(key, fn(...args));\n    return cache.get(key)!;\n  };\n}\n",
  "src/core/percent.ts": 'export function percent(part: number, whole: number): string {\n  return whole ? ((part / whole) * 100).toFixed(1) + "%" : "0.0%";\n}\n',
  "src/core/index.ts": 'export { format as formatMoney } from "./money";\nexport * as money from "./money";\nexport * from "./rounding";\nexport * from "./memo";\nexport * from "./percent";\nexport * from "./tax";\nexport * from "./discount";\n',
  "src/shared/text.ts": 'export { formatMoney as price } from "../core";\n\nexport function plural(n: number, word: string): string {\n  return n + " " + word + (n === 1 ? "" : "s");\n}\n',

  // Callers of core/money#format, each bound in a different way.
  "src/billing/invoice.ts": 'import { format } from "../core/money";\n\nexport function invoiceTotal(cents: number): string {\n  return "Total due: " + format(cents, "USD");\n}\n',
  "src/orders/receipt.ts": 'import { format as money } from "../core/money";\n\nexport function orderReceipt(id: string, cents: number): string {\n  return "Order " + id + " paid " + money(cents, "USD");\n}\n',
  "src/payouts/statement.ts": 'import * as Money from "../core/money";\n\nexport function payoutLine(name: string, cents: number): string {\n  return name + " gets " + Money.format(cents, "GBP");\n}\n',
  "src/refunds/notice.ts": 'import { formatMoney } from "../core";\n\nexport function refundNotice(cents: number): string {\n  return "Refunded " + formatMoney(-cents, "USD");\n}\n',
  "src/carts/badge.ts": 'import { formatMoney as fmt } from "../core";\nimport { plural } from "../shared/text";\n\nexport function cartBadge(items: number, cents: number): string {\n  return plural(items, "item") + ", " + fmt(cents, "EUR");\n}\n',
  "src/taxes/summary.ts": 'import { price } from "../shared/text";\n\nexport function taxSummary(cents: number): string {\n  return "Tax: " + price(cents, "USD");\n}\n',
  "src/shipping/label.ts": 'import { format as formatCost } from "../core/money";\nimport { format } from "./format";\n\nexport function shippingLabel(kg: number, cents: number): string {\n  return format(kg, "kg") + " for " + formatCost(cents, "USD");\n}\n',
  "src/loyalty/points.ts": 'import { format } from "../core/money";\n\nexport function pointsWorth(points: number, member: { currency: string }): string {\n  return (\n    "Worth " +\n    format(\n      points * 5,\n      member.currency,\n    )\n  );\n}\n',
  "src/accounts/balance.ts": 'import { format } from "../core/money";\n\nexport function balanceLine(open: number, close: number): string {\n  return "Open " + format(open, "USD") + ", close " + format(close, "USD");\n}\n',
  "src/catalog/tag.ts": 'import { format } from "../core/money";\n\nexport const priceTag = (cents: number): string => format(cents, "EUR");\n',
  "src/reports/columns.ts": 'import { format } from "../core/money";\n\ninterface Row {\n  id: string;\n  cents: number;\n  currency: string;\n}\n\nconst COLUMNS: Record<string, (r: Row) => string> = {\n  id: (r) => r.id,\n  amount: (r) => format(r.cents, r.currency),\n};\n\nexport function reportRow(r: Row): string {\n  return Object.values(COLUMNS).map((column) => column(r)).join(" | ");\n}\n',
  "src/vouchers/print.ts": 'import { format } from "../core/money";\n\nfunction raw(cents: number, currency: string): string {\n  return cents + currency;\n}\n\nexport function printVoucher(cents: number, currency: string, plain: boolean): string {\n  const render = plain ? raw : format;\n  return "Voucher " + render(cents, currency);\n}\n',
  "src/partners/feed.ts": 'import { money } from "../core";\n\nexport function feedPrice(cents: number): string {\n  return "price=" + money.format(cents, "USD");\n}\n',
  "src/admin/panel.ts": 'import { format } from "../core/money";\n\nexport class AdminPanel {\n  constructor(private currency: string) {}\n\n  headline(cents: number): string {\n    return "Today: " + format(cents, this.currency);\n  }\n}\n',

  // Dependents of core/rounding#round, up to five levels deep, plus same-named functions that do not use it.
  "src/core/tax.ts": 'import { round } from "./rounding";\n\nexport function taxOn(cents: number, rate: number): number {\n  return round(cents * rate);\n}\n',
  "src/core/discount.ts": 'import { round as nearest } from "./rounding";\n\nexport function applyDiscount(cents: number, percentOff: number): number {\n  return cents - nearest((cents * percentOff) / 100);\n}\n\nexport function isDiscounted(before: number, after: number): boolean {\n  return after < before;\n}\n',
  "src/billing/totals.ts": 'import { taxOn } from "../core";\n\nfunction withTax(cents: number): number {\n  return cents + taxOn(cents, 0.2);\n}\n\nexport function netTotal(lines: number[]): number {\n  return withTax(lines.reduce((a, b) => a + b, 0));\n}\n\nexport function lineCount(lines: number[]): number {\n  return lines.length;\n}\n',
  "src/carts/totals.ts": 'import { applyDiscount as less } from "../core";\n\nexport function cartTotal(cents: number, coupon: number): number {\n  return coupon ? less(cents, coupon) : cents;\n}\n',
  "src/shipping/rates.ts": 'import { round as whole } from "../core";\n\nexport function shippingRate(kg: number): number {\n  return 500 + whole(kg * 120);\n}\n\nexport function isHeavy(kg: number): boolean {\n  return kg > 30;\n}\n',
  "src/orders/checkout.ts": 'import { netTotal as total } from "../billing/totals";\n\nexport function checkoutTotal(lines: number[]): number {\n  return total(lines) + 99;\n}\n',
  "src/subscriptions/renew.ts": 'import { cartTotal } from "../carts/totals";\n\nexport const renewalCharge = (cents: number): number => cartTotal(cents, 10);\n',
  "src/partners/quote.ts": 'import * as Rates from "../shipping/rates";\n\nexport function partnerQuote(kg: number): number {\n  return Rates.shippingRate(kg) * 2;\n}\n\nexport function partnerCanShip(kg: number): boolean {\n  return !Rates.isHeavy(kg);\n}\n',
  "src/reports/daily.ts": 'import { checkoutTotal } from "../orders/checkout";\n\nexport function dailyRevenue(orders: number[][]): number {\n  return orders.map((o) => checkoutTotal(o)).reduce((a, b) => a + b, 0);\n}\n',
  "src/notifications/message.ts": 'import { renewalCharge } from "../subscriptions/renew";\n\nexport function renewalMessage(cents: number): string {\n  return "You will be charged " + renewalCharge(cents) + " cents";\n}\n',
  "src/admin/digest.ts": 'import { lineCount } from "../billing/totals";\nimport { dailyRevenue } from "../reports/daily";\n\nexport function opsDigest(orders: number[][]): string {\n  return "Revenue " + dailyRevenue(orders);\n}\n\nexport function orderSizes(orders: number[][]): number[] {\n  return orders.map((o) => lineCount(o));\n}\n',
  "src/inventory/totals.ts": 'import { round } from "./format";\n\nexport function netTotal(counts: number[]): number {\n  return round(counts.reduce((a, b) => a + b, 0));\n}\n',
  "src/analytics/checkout.ts": 'import { netTotal } from "../inventory/totals";\n\nexport function checkoutTotal(counts: number[]): number {\n  return netTotal(counts);\n}\n',
  "src/support/estimate.ts": 'import { checkoutTotal } from "../analytics/checkout";\n\nexport function estimateLoad(counts: number[]): number {\n  return checkoutTotal(counts) / 8; // not the money one: no core round() here\n}\n',

  // Journal#post among 24 unrelated Store#post methods.
  "src/accounts/journal.ts": 'export interface Entry {\n  memo: string;\n  cents: number;\n}\n\nexport class Journal {\n  protected entries: Entry[] = [];\n\n  post(entry: Entry): number {\n    this.entries.push(entry);\n    return this.balance();\n  }\n\n  postAll(entries: Entry[]): number {\n    for (const e of entries) this.post(e);\n    return this.balance();\n  }\n\n  balance(): number {\n    return this.entries.reduce((sum, e) => sum + e.cents, 0);\n  }\n}\n\nconst journals = new Map<string, Journal>();\n\nexport function openJournal(name: string): Journal {\n  if (!journals.has(name)) journals.set(name, new Journal());\n  return journals.get(name)!;\n}\n',
  "src/accounts/audited.ts": 'import { type Entry, Journal } from "./journal";\n\nexport class AuditedJournal extends Journal {\n  readonly log: string[] = [];\n\n  override post(entry: Entry): number {\n    this.log.push(entry.memo);\n    return super.post(entry);\n  }\n}\n',
  "src/billing/close.ts": 'import type { Journal } from "../accounts/journal";\n\nexport function closeMonth(books: Journal, cents: number): number {\n  return books.post({ memo: "close", cents });\n}\n',
  "src/payouts/settle.ts": 'import type { Journal } from "../accounts/journal";\nimport type { PayoutsStore } from "./store";\n\nexport class Settler {\n  constructor(private journal: Journal, private store: PayoutsStore) {}\n\n  settle(id: string, cents: number): string {\n    const queued = this.store.post({ id, cents, qty: 1 });\n    const balance = this.journal.post({ memo: id, cents: -cents });\n    return queued + "/" + balance;\n  }\n}\n',
  "src/refunds/reverse.ts": 'import { openJournal } from "../accounts/journal";\n\nexport function reverseCharge(cents: number): number {\n  return openJournal("refunds").post({ memo: "reverse", cents: -cents });\n}\n',
  "src/taxes/remit.ts": 'import type { Journal } from "../accounts/journal";\nimport type { TaxesStore } from "./store";\n\nexport interface RemitContext {\n  books: Journal;\n  queue: TaxesStore;\n}\n\nexport function remit(ctx: RemitContext, cents: number): string {\n  const { books, queue } = ctx;\n  const position = queue.post({ id: "remit", cents, qty: 1 });\n  return position + ":" + books.post({ memo: "tax", cents });\n}\n',
  "src/orders/capture.ts": 'import type { Journal } from "../accounts/journal";\nimport type { OrdersStore } from "./store";\n\nexport function capture(targets: Journal[], stores: OrdersStore[], cents: number): number[] {\n  stores.forEach((t) => t.post({ id: "capture", cents, qty: 1 }));\n  return targets.map((t) => t.post({ memo: "capture", cents }));\n}\n',
  "src/subscriptions/cycle.ts": 'import type { Journal } from "../accounts/journal";\n\nexport function runCycle(cents: number, journal?: Journal): number {\n  return journal?.post({ memo: "cycle", cents }) ?? 0;\n}\n',
  "src/admin/replay.ts": 'import { AuditedJournal } from "../accounts/audited";\n\nexport function replay(memos: string[]): string[] {\n  const audited = new AuditedJournal();\n  for (const memo of memos) audited.post({ memo, cents: 1 });\n  return audited.log;\n}\n',

  // legacy: ten functions are in use (some only through aliases, namespaces or tests), ten are not.
  "src/legacy/strings.ts": 'export function padCode(code: string): string {\n  return code.padStart(8, "0");\n}\n\nexport function stripMarks(s: string): string {\n  return s.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "");\n}\n\nexport function titleCase(s: string): string {\n  return stripMarks(s).replace(/\\b\\w/g, (c) => c.toUpperCase());\n}\n\nexport function shoutCase(s: string): string {\n  return stripMarks(s).toUpperCase() + "!";\n}\n\nexport function dashJoin(parts: string[]): string {\n  return parts.join("-");\n}\n',
  "src/legacy/dates.ts": 'export function isoDay(ms: number): string {\n  return new Date(ms).toISOString().slice(0, 10);\n}\n\nexport function quarterOf(month: number): number {\n  return Math.floor((month - 1) / 3) + 1;\n}\n\nexport function addDays(ms: number, days: number): number {\n  return ms + days * 86_400_000;\n}\n\nexport function monthEnd(ms: number): number {\n  return addDays(ms, 30);\n}\n\nexport function weekLabel(ms: number): string {\n  return isoDay(ms) + ".." + isoDay(monthEnd(ms));\n}\n',
  "src/legacy/numbers.ts": 'export function clamp(n: number, lo: number, hi: number): number {\n  return Math.min(hi, Math.max(lo, n));\n}\n\nexport function sumBy(xs: number[]): number {\n  return xs.reduce((a, b) => a + b, 0);\n}\n\nexport function average(xs: number[]): number {\n  return xs.length ? sumBy(xs) / xs.length : 0;\n}\n\nexport function percent(part: number, whole: number): number {\n  return clamp((part / whole) * 100, 0, 100);\n}\n\nexport function lerp(a: number, b: number, t: number): number {\n  return a + (b - a) * t;\n}\n',
  "src/legacy/ids.ts": 'export function checksum(s: string): number {\n  return [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 97, 7);\n}\n\nexport function parseId(id: string): { base: string; ok: boolean } {\n  const [base, sum] = id.split(":");\n  return { base, ok: checksum(base) === Number(sum) };\n}\n\nexport function mergeIds(a: string, b: string): string {\n  return [a, b].sort().join("+");\n}\n\nexport function shortId(id: string): string {\n  return id.slice(0, 6);\n}\n\nexport function legacyId(n: number): string {\n  return "L" + shortId(String(n));\n}\n',
  "src/legacy/index.ts": 'export * from "./strings";\nexport * from "./dates";\nexport * from "./numbers";\nexport * from "./ids";\n',
  "src/suppliers/codes.ts": 'import { padCode } from "../legacy/strings";\n\n// Codes used to be built with dashJoin(); they are fixed width now.\nexport function supplierCode(n: number): string {\n  return padCode(String(n));\n}\n',
  "src/reviews/heading.ts": 'import * as Strings from "../legacy/strings";\n\nexport function reviewHeading(s: string): string {\n  return Strings.titleCase(s);\n}\n',
  "src/returns/window.ts": 'import { isoDay as day } from "../legacy";\n\nexport function returnBy(ms: number): string {\n  return "Return by " + day(ms);\n}\n',
  "src/coupons/limits.ts": 'import { clamp as within } from "../legacy/numbers";\nimport { percent } from "../core/percent";\n\nexport function couponShare(off: number, total: number): string {\n  return percent(within(off, 0, total), total);\n}\n',
  "src/search/score.ts": 'import * as legacy from "../legacy";\n\nexport const HELP = "Ids are shown with shortId() in the old console.";\n\nexport function searchScore(hits: number[]): number {\n  return legacy.sumBy(hits);\n}\n',
  "src/support/ids.ts": 'import { mergeIds, parseId } from "../legacy/ids";\n\nconst ACTIONS = { mergeIds };\n\nexport function ticketKey(a: string, b: string): string {\n  return ACTIONS.mergeIds(parseId(a).base, parseId(b).base);\n}\n',

  // memoize: three features share the cache helper.
  "src/billing/convert.ts": 'import { memoize } from "../core/memo";\n\nconst RATES: Record<string, Record<string, number>> = {\n  EUR: { "2026-01-01": 1.1, "2026-02-01": 1.2 },\n  GBP: { "2026-01-01": 1.3, "2026-02-01": 1.4 },\n};\n\nexport const rateFor = memoize((currency: string, day: string): number => RATES[currency]?.[day] ?? 1);\n\nexport function toUsd(cents: number, currency: string, day: string): number {\n  return Math.round(cents * rateFor(currency, day));\n}\n',
  "src/billing/yearly.ts": 'import { toUsd } from "./convert";\n\nexport interface Charge {\n  cents: number;\n  currency: string;\n  day: string;\n}\n\nexport function yearlyUsd(charges: Charge[]): number {\n  return charges.reduce((sum, c) => sum + toUsd(c.cents, c.currency, c.day), 0);\n}\n',
  "src/taxes/lookup.ts": 'import { memoize } from "../core/memo";\n\nconst RATES: Record<string, number> = { "DE/food": 7, "DE/books": 7, "DE/other": 19, "FR/food": 5, "FR/other": 20 };\n\nexport const taxRate = memoize((country: string, kind: string): number => RATES[country + "/" + kind] ?? RATES[country + "/other"] ?? 0);\n',
  "src/shipping/zones.ts": 'import { memoize } from "../core/memo";\n\nexport const zoneFee = memoize((zone: number, express: boolean): number => zone * 100 + (express ? 900 : 0));\n',

  // Visible tests: deliberately thin.
  "test/smoke.test.ts": 'import { expect, test } from "bun:test";\nimport { closeMonth } from "../src/billing/close";\nimport { Journal } from "../src/accounts/journal";\nimport { invoiceTotal } from "../src/billing/invoice";\nimport { ordersView } from "../src/orders";\nimport { orderReceipt } from "../src/orders/receipt";\nimport { quarterOf } from "../src/legacy";\n\ntest("invoice", () => expect(invoiceTotal(1250)).toBe("Total due: USD 12.50"));\ntest("receipt", () => expect(orderReceipt("A1", 500)).toBe("Order A1 paid USD 5.00"));\ntest("close", () => expect(closeMonth(new Journal(), 10)).toBe(10));\ntest("orders view", () => expect(ordersView([{ id: "a", cents: 5, qty: 2 }])).toContain("Orders"));\ntest("quarter", () => expect(quarterOf(5)).toBe(2));\n',
};

const REPO: Record<string, string> = Object.assign({}, ...DOMAINS.map(domain), CORE);
const YEARLY_TEST = 'import { expect, test } from "bun:test";\nimport { yearlyUsd } from "../src/billing/yearly";\n\ntest("uses the rate of each day", () => {\n  expect(yearlyUsd([\n    { cents: 1000, currency: "EUR", day: "2026-01-01" },\n    { cents: 1000, currency: "EUR", day: "2026-02-01" },\n  ])).toBe(2300);\n});\n';

/** Everything that depends on core/rounding#round. */
export const IMPACT = ["src/admin/digest.ts#opsDigest", "src/billing/totals.ts#netTotal", "src/carts/totals.ts#cartTotal", "src/core/discount.ts#applyDiscount", "src/core/tax.ts#taxOn", "src/notifications/message.ts#renewalMessage", "src/orders/checkout.ts#checkoutTotal", "src/partners/quote.ts#partnerQuote", "src/reports/daily.ts#dailyRevenue", "src/shipping/rates.ts#shippingRate", "src/subscriptions/renew.ts#renewalCharge"];
/** legacy exports that must survive; the rest must go. */
export const LEGACY_LIVE: Record<string, string[]> = { strings: ["padCode", "stripMarks", "titleCase"], dates: ["isoDay", "quarterOf"], numbers: ["clamp", "sumBy"], ids: ["checksum", "mergeIds", "parseId"] };

const NAMESAKES = DOMAINS.map((d) => `src/${d}`);
const domainsUntouched = (file: string) => ({ cmd: `git diff --quiet HEAD -- ${NAMESAKES.map((d) => `${d}/${file}`).join(" ")}` });
const eq = (pairs: [string, unknown][]) => pairs.map(([expr, want]) => `if (JSON.stringify(${expr})!==${JSON.stringify(JSON.stringify(want))}) { console.log(${JSON.stringify(expr)}, ${expr}); process.exit(1); }`).join(" ");
const readImpact = 'const a=(await Bun.file("impact.json").json()).map((s)=>s.replace(/^\\.\\//,"")); const want=' + JSON.stringify(IMPACT) + ";";
const plan = 'import {planBatches as p} from "./src/core/plan"; const err=(f)=>{try{f()}catch(e){return e}}; const j=(id,needs,priority,group)=>({id,...(needs&&{needs}),...(priority!==undefined&&{priority}),...(group&&{group})}); ';

export const HARD_SUITE: EvalCase[] = [
  {
    id: "hard-signature",
    prompt: 'In src/core/money.ts, give `format` a required third parameter `style: "short" | "long"`. "short" returns exactly what `format` returns today. "long" returns the amount first and then the currency, e.g. format(-1250, "USD", "long") is "-12.50 USD". Any other value, including a missing one, must throw a RangeError. Update every caller of this function in the repo to pass "short" so that its output stays the same. Other functions that happen to be called `format` must not change. `bun test` must pass.',
    files: REPO,
    checks: [
      js(`import {format as f} from "./src/core/money"; const t=(...a)=>{try{f(...a);return false}catch(e){return e instanceof RangeError}}; if (f.length!==3||!t(1,"USD")||!t(1,"USD","x")) process.exit(1); ${eq([['f(-1250,"USD","short")', "-USD 12.50"], ['f(-1250,"USD","long")', "-12.50 USD"], ['f(5,"EUR","long")', "0.05 EUR"]])}`),
      js(`import {invoiceTotal as a} from "./src/billing/invoice"; import {orderReceipt as b} from "./src/orders/receipt"; import {payoutLine as c} from "./src/payouts/statement"; import {balanceLine as d} from "./src/accounts/balance"; import {pointsWorth as e} from "./src/loyalty/points"; import {priceTag as g} from "./src/catalog/tag"; import {shippingLabel as h} from "./src/shipping/label"; ${eq([["a(100)", "Total due: USD 1.00"], ['b("Z",250)', "Order Z paid USD 2.50"], ['c("Al",999)', "Al gets GBP 9.99"], ["d(100,-200)", "Open USD 1.00, close -USD 2.00"], ['e(10,{currency:"EUR"})', "Worth EUR 0.50"], ["g(5)", "EUR 0.05"], ["h(2,700)", "2kg for USD 7.00"]])}`),
      js(`import {refundNotice as a} from "./src/refunds/notice"; import {cartBadge as b} from "./src/carts/badge"; import {taxSummary as c} from "./src/taxes/summary"; import {feedPrice as d} from "./src/partners/feed"; ${eq([["a(100)", "Refunded -USD 1.00"], ["b(1,100)", "1 item, EUR 1.00"], ["c(20)", "Tax: USD 0.20"], ["d(1)", "price=USD 0.01"]])}`),
      js(`import {reportRow as a} from "./src/reports/columns"; import {printVoucher as b} from "./src/vouchers/print"; import {AdminPanel as P} from "./src/admin/panel"; ${eq([['a({id:"r",cents:100,currency:"USD"})', "r | USD 1.00"], ['b(100,"USD",false)', "Voucher USD 1.00"], ['b(100,"USD",true)', "Voucher 100USD"], ['new P("GBP").headline(100)', "Today: GBP 1.00"]])}`),
      domainsUntouched("format.ts"),
      { cmd: "bun test" },
    ],
    budget: { steps: 40, tokens: 500_000 }, tags: ["structure"],
  },
  {
    id: "hard-impact",
    prompt: 'I plan to change how `round` in src/core/rounding.ts rounds. Find every exported function in src whose result could change because of it, directly or through any number of other functions. Write them to impact.json in the repo root as a JSON array of strings like "src/core/example.ts#functionName", using the file where each function is defined. Include exported arrow functions. Leave out `round` itself, functions that are not exported, and functions that only share a name with an affected one. Do not modify any other file.',
    files: REPO,
    checks: [
      js(`${readImpact} const miss=want.filter((x)=>!a.includes(x)); if (miss.length) { console.log("missing",miss); process.exit(1); }`),
      js(`${readImpact} const extra=a.filter((x)=>!want.includes(x)); if (!a.length||extra.length) { console.log("extra",extra); process.exit(1); }`),
      { cmd: "git diff --quiet HEAD -- src test" },
    ],
    budget: { steps: 25, tokens: 300_000 }, tags: ["structure"],
  },
  {
    id: "hard-rename-method",
    prompt: "Rename the method `post` of the class `Journal` (src/accounts/journal.ts) to `record`, including its override in the subclass, and update every place in the repo that calls it. Keep no alias for the old name. Many other classes have their own `post` method: leave those and their callers alone. `postAll` keeps its name. `bun test` must pass.",
    files: REPO,
    checks: [
      js(`import {Journal} from "./src/accounts/journal"; import {AuditedJournal} from "./src/accounts/audited"; const j=new Journal(), a=new AuditedJournal(); if (j.post||a.post) process.exit(1); ${eq([['j.record({memo:"m",cents:5})', 5], ['j.postAll([{memo:"n",cents:2}])', 7], ['a.postAll([{memo:"x",cents:1}])', 1], ["a.log", ["x"]]])}`),
      js(`import {Journal} from "./src/accounts/journal"; import {closeMonth as c} from "./src/billing/close"; import {reverseCharge as r} from "./src/refunds/reverse"; import {runCycle as y} from "./src/subscriptions/cycle"; import {replay as p} from "./src/admin/replay"; ${eq([["c(new Journal(),3)", 3], ["r(4)", -4], ["y(5,new Journal())", 5], ["y(5)", 0], ['p(["a","b"])', ["a", "b"]]])}`),
      js(`import {Journal} from "./src/accounts/journal"; import {Settler} from "./src/payouts/settle"; import {PayoutsStore} from "./src/payouts/store"; import {remit} from "./src/taxes/remit"; import {TaxesStore} from "./src/taxes/store"; import {capture} from "./src/orders/capture"; import {OrdersStore} from "./src/orders/store"; const s=new OrdersStore(); ${eq([['new Settler(new Journal(),new PayoutsStore()).settle("a",5)', "1/-5"], ["remit({books:new Journal(),queue:new TaxesStore()},6)", "1:6"], ["capture([new Journal()],[s],7)", [7]], ["s.all().length", 1]])}`),
      domainsUntouched("store.ts"),
      domainsUntouched("service.ts"),
      { cmd: "bun test" },
    ],
    budget: { steps: 35, tokens: 450_000 }, tags: ["structure"],
  },
  {
    id: "hard-dead-code",
    prompt: "Clean up src/legacy: delete every exported function in strings.ts, dates.ts, numbers.ts and ids.ts that is not used by any code in src or test. The `export *` lines in src/legacy/index.ts do not count as a use, and neither do comments or strings. A function that is used only by functions you delete is also unused, so delete it too. Keep every function that is still needed, and keep it exported. Do not change files outside src/legacy. `bun test` must pass.",
    files: REPO,
    checks: [
      ...Object.entries(LEGACY_LIVE).map(([f, live]) => js(`import * as m from "./src/legacy/${f}"; ${eq([["Object.keys(m).sort()", live]])}`)),
      js(`import {supplierCode as a} from "./src/suppliers/codes"; import {reviewHeading as b} from "./src/reviews/heading"; import {returnBy as c} from "./src/returns/window"; import {couponShare as d} from "./src/coupons/limits"; import {searchScore as e} from "./src/search/score"; import {ticketKey as g} from "./src/support/ids"; ${eq([["a(42)", "00000042"], ['b("a caf\u00e9 b")', "A Cafe B"], ["c(0)", "Return by 1970-01-01"], ["d(5,10)", "50.0%"], ["e([1,2])", 3], ['g("b:1","a:2")', "a+b"]])}`),
      { cmd: 'git diff --quiet HEAD -- src test ":(exclude)src/legacy"' },
      { cmd: "bun test" },
    ],
    budget: { steps: 35, tokens: 400_000 }, tags: ["structure"],
  },
  {
    id: "hard-root-cause",
    prompt: "The test in test/yearly.test.ts fails. Find the root cause and fix it there, not in the code that shows the symptom: other features suffer from the same bug. After the fix, calls with different arguments must never share a cached result, and repeated calls with the same arguments must still be cached. Do not change the test. `bun test` must pass.",
    files: { ...REPO, "test/yearly.test.ts": YEARLY_TEST },
    checks: [
      { cmd: "bun test && git diff --quiet HEAD -- test" },
      js(`import {taxRate as t} from "./src/taxes/lookup"; import {zoneFee as z} from "./src/shipping/zones"; ${eq([['[t("DE","food"),t("DE","other"),t("FR","other"),t("DE","food")]', [7, 19, 20, 7]], ["[z(1,false),z(1,true),z(2,false)]", [100, 1000, 200]]])}`),
      js(`import {memoize} from "./src/core/memo"; let n=0; const f=memoize((a,b)=>{n++; return a+"|"+b}); f("x","y"); f("x","y"); f("x","z"); f("x","y"); if (n!==2) process.exit(1); const g=memoize(()=>{n++; return undefined}); g(); g(); if (n!==3) process.exit(1);`),
      js(`import {memoize} from "./src/core/memo"; const f=memoize((...a)=>JSON.stringify(a)); const cs=[["a,b","c"],["a","b,c"],["a","b","c"],[1,"2"],["1",2],["1","2"],["a"],["a",""]]; for (const c of cs) f(...c); for (const c of cs) if (f(...c)!==JSON.stringify(c)) { console.log("shared",c); process.exit(1); }`),
    ],
    budget: { steps: 15, tokens: 150_000 }, tags: ["neutral"],
  },
  {
    id: "hard-planner",
    prompt: `Create src/core/plan.ts exporting \`interface Job { id: string; needs?: string[]; priority?: number; group?: string }\` and \`function planBatches(jobs: Job[], limit: number): string[][]\`. It splits jobs into batches of ids that run one after another. Rules:
1. A job may only be in a batch if everything it needs is in an earlier batch.
2. Fill each batch greedily with up to \`limit\` ready jobs: higher priority first (default 0), ties in input order.
3. Two jobs with the same \`group\` may not be in the same batch. Skip the later one and keep filling the batch with the next ready jobs. Jobs without a group never conflict.
4. Within a batch, ids are listed in the order they were chosen.
5. If \`limit\` is not a whole number of at least 1, throw a RangeError.
6. If an id occurs twice, throw an Error with the message "duplicate job: ID".
7. If a job needs an id that does not exist, throw an Error with the message "unknown dependency: JOB needs ID".
8. If jobs need each other in a circle, throw an Error whose message lists only the circle, following \`needs\`, starting and ending with its member that comes first in the input: "cycle: a -> b -> a". Jobs that merely depend on the circle are not listed.
9. No jobs gives []. Do not modify the input. It must handle 20000 jobs in a single chain in under 5 seconds.
Export it from src/core/index.ts as well, add a test in test/plan.test.ts, and make sure \`bun test\` passes.`,
    files: REPO,
    checks: [
      js(`${plan}${eq([["p([],3)", []], ['p([j("a",["b"]),j("b"),j("c")],2)', [["b", "c"], ["a"]]], ['p([j("a"),j("b",0,5),j("c",0,5),j("d",0,-1)],2)', [["b", "c"], ["a", "d"]]], ['p([j("a",["b","b"]),j("b")],1)', [["b"], ["a"]]]])}`),
      js(`${plan}${eq([['p([j("a",0,2,"g"),j("b",0,1,"g"),j("c"),j("d")],2)', [["a", "c"], ["b", "d"]]], ['p([j("a",0,0,"g"),j("b",0,0,"g"),j("c",["b"],9,"g")],3)', [["a"], ["b"], ["c"]]], ['p([j("a"),j("b"),j("c")],9)', [["a", "b", "c"]]]])}`),
      js(`${plan}${eq([["[0,1.5,NaN,-1].map((n)=>err(()=>p([j(\"a\")],n)) instanceof RangeError)", [true, true, true, true]], ['err(()=>p([j("a"),j("a")],1)).message', "duplicate job: a"], ['err(()=>p([j("a",["z"])],1)).message', "unknown dependency: a needs z"]])}`),
      js(`${plan}${eq([['err(()=>p([j("x",["c"]),j("ok"),j("b",["c"]),j("c",["d"]),j("d",["ok","b"])],2)).message', "cycle: b -> c -> d -> b"], ['err(()=>p([j("s",["s"])],1)).message', "cycle: s -> s"]])}`),
      js(`${plan}const xs=[j("n0"),...Array.from({length:19999},(_,i)=>j("n"+(i+1),["n"+i]))].reverse(); const before=JSON.stringify(xs); const t=performance.now(); const r=p(xs,4); if (r.length!==20000||r[0][0]!=="n0"||performance.now()-t>5000||JSON.stringify(xs)!==before) process.exit(1);`),
      js('import {planBatches} from "./src/core"; if (typeof planBatches!=="function"||!(await Bun.file("test/plan.test.ts").exists())) process.exit(1);'),
      { cmd: "bun test" },
    ],
    budget: { steps: 20, tokens: 200_000 }, tags: ["neutral"],
  },
];
