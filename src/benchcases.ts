/**
 * Coding suite for `myelin bench --suite coding`.
 *  - tag "structure": needs the call structure (aliases, barrels, same-named methods), where grep alone misleads.
 *  - tag "neutral":   ordinary coding; shows whether extra tooling costs tokens where it cannot help.
 * Checks are hidden: they run after the agent finishes, and the agent never sees them. Prompts never name a tool.
 */
import type { EvalCase } from "./eval";

const T = 'import { expect, test } from "bun:test";\n';
const js = (code: string) => ({ cmd: `bun -e '${code}'` }); // code must not contain single quotes

const shop: Record<string, string> = {
  "src/money.ts": "export function formatPrice(cents: number): string {\n  return \"$\" + (cents / 100).toFixed(2);\n}\n\nexport function roundHalfUp(n: number): number {\n  return Math.floor(n + 0.5);\n}\n",
  "src/index.ts": 'export * from "./money";\n',
  "src/cart.ts": 'import { formatPrice as money } from "./money";\n\nexport function cartLabel(cents: number): string {\n  return "Cart: " + money(cents);\n}\n',
  "src/invoice.ts": 'import * as Money from "./money";\n\nexport function invoiceLine(name: string, cents: number): string {\n  return name + " " + Money.formatPrice(cents);\n}\n',
  "src/email.ts": 'import { formatPrice } from "./index";\n\n// formatPrice(cents) gives a display string\nexport function receipt(cents: number): string {\n  return "You paid " + formatPrice(cents);\n}\n',
  "src/tax.ts": 'import { roundHalfUp as round } from "./index";\n\nexport function taxFor(cents: number): number {\n  return round(cents * 0.2);\n}\n',
  "src/checkout.ts": 'import { taxFor } from "./tax";\n\nexport function grandTotal(cents: number): number {\n  return cents + taxFor(cents);\n}\n',
  "src/docs.ts": 'export const HELP = "Use formatPrice(cents) to show a price and roundHalfUp(n) to round.";\n',
  "test/shop.test.ts": T + 'import { cartLabel } from "../src/cart";\ntest("cart", () => expect(cartLabel(1250)).toBe("Cart: $12.50"));\n',
};

export const CODING_SUITE: EvalCase[] = [
  {
    id: "change-signature",
    prompt: "In src/money.ts, change `formatPrice` to take a required second parameter `symbol: string` that replaces the hard-coded \"$\". Update every caller so each one passes \"$\" and its output stays the same. `bun test` must pass.",
    files: shop,
    checks: [
      js('import {formatPrice} from "./src/money"; if (formatPrice(500,"E")!=="E5.00" || formatPrice.length!==2) process.exit(1)'), // length 1 = optional parameter, which hides missed callers
      js('import {cartLabel} from "./src/cart"; if (cartLabel(1250)!=="Cart: $12.50") process.exit(1)'),
      js('import {invoiceLine} from "./src/invoice"; if (invoiceLine("a",100)!=="a $1.00") process.exit(1)'),
      js('import {receipt} from "./src/email"; if (receipt(100)!=="You paid $1.00") process.exit(1)'),
      { cmd: "bun test" },
    ],
    budget: { steps: 16, tokens: 120_000 }, tags: ["structure"],
  },
  {
    id: "find-impact",
    prompt: "I want to change how `roundHalfUp` rounds. Which exported functions would be affected, directly or indirectly? List the function names. Do not modify any files.",
    files: shop,
    checks: [{ answer_contains: "taxFor" }, { answer_contains: "grandTotal" }, { cmd: "git diff --quiet -- src test" }],
    budget: { steps: 8, tokens: 50_000 }, tags: ["structure"],
  },
  {
    id: "rename-one-method",
    prompt: "Rename the method `total` on the class `Cart` to `sum`, and update everything that calls it. The class `Invoice` also has a `total` method: leave that one and its callers alone. `bun test` must pass.",
    files: {
      "src/cart.ts": "export class Cart {\n  constructor(private xs: number[]) {}\n  total(): number {\n    return this.xs.reduce((a, b) => a + b, 0);\n  }\n  average(): number {\n    return this.total() / this.xs.length;\n  }\n}\n",
      "src/invoice.ts": "export class Invoice {\n  constructor(private amount: number) {}\n  total(): number {\n    return this.amount;\n  }\n}\n",
      "src/report.ts": 'import { Cart } from "./cart";\nimport { Invoice } from "./invoice";\n\nexport function report(xs: number[], amount: number): string {\n  const c = new Cart(xs);\n  const i = new Invoice(amount);\n  return c.total() + "/" + i.total();\n}\n',
      "test/report.test.ts": T + 'import { report } from "../src/report";\ntest("report", () => expect(report([1, 2], 9)).toBe("3/9"));\n',
    },
    checks: [
      js('import {Cart} from "./src/cart"; const c = new Cart([2,4]) as any; if (c.sum()!==6 || c.average()!==3 || c.total) process.exit(1)'),
      js('import {Invoice} from "./src/invoice"; if (new Invoice(7).total()!==7) process.exit(1)'),
      js('import {report} from "./src/report"; if (report([1,2],9)!=="3/9") process.exit(1)'),
    ],
    budget: { steps: 14, tokens: 90_000 }, tags: ["structure"],
  },
  {
    id: "lru-cache",
    prompt: "Create src/lru.ts exporting `class LRUCache` with `constructor(capacity: number)`, `get(key: string)` (returns undefined if missing) and `put(key: string, value: number)`. When full, evict the least recently used key; both get and put count as use. Add a test in test/lru.test.ts and make sure `bun test` passes.",
    files: { "src/index.ts": "export {};\n" },
    checks: [
      js('import {LRUCache} from "./src/lru"; const c=new LRUCache(2); c.put("a",1); c.put("b",2); c.get("a"); c.put("c",3); if (c.get("b")!==undefined||c.get("a")!==1||c.get("c")!==3) process.exit(1)'),
      js('import {LRUCache} from "./src/lru"; const c=new LRUCache(2); c.put("a",0); c.put("b",2); c.put("a",0); c.put("c",3); if (c.get("a")!==0||c.get("b")!==undefined) process.exit(1)'),
      { cmd: "bun test" },
    ],
    budget: { steps: 14, tokens: 90_000 }, tags: ["neutral"],
  },
  {
    id: "async-bug",
    prompt: "`loadAll` in src/load.ts returns before its work is finished, so the test fails. Fix it without changing the test. Results must be in the same order as the input ids.",
    files: {
      "src/load.ts": "export async function loadAll(ids: number[], fetchOne: (id: number) => Promise<string>): Promise<string[]> {\n  const out: string[] = [];\n  ids.forEach(async (id) => {\n    out.push(await fetchOne(id));\n  });\n  return out;\n}\n",
      "test/load.test.ts": T + 'import { loadAll } from "../src/load";\ntest("loads all", async () => expect(await loadAll([1, 2], async (i) => "r" + i)).toEqual(["r1", "r2"]));\n',
    },
    checks: [
      { cmd: "bun test" },
      js('import {loadAll} from "./src/load"; const r=await loadAll([3,1,2], (i)=>new Promise((ok)=>setTimeout(()=>ok("r"+i), i*10))); if (r.join()!=="r3,r1,r2") process.exit(1)'),
      { file: "test/load.test.ts", contains: 'toEqual(["r1", "r2"])' },
    ],
    budget: { steps: 10, tokens: 60_000 }, tags: ["neutral"],
  },
  {
    id: "csv-quotes",
    prompt: "`parseLine` in src/csv.ts splits on every comma, even inside double quotes. Fix it: quoted fields may contain commas, the surrounding quotes are removed, and a doubled quote (\"\") inside a quoted field means one literal quote. `bun test` must pass; don't change the test.",
    files: {
      "src/csv.ts": 'export function parseLine(line: string): string[] {\n  return line.split(",");\n}\n',
      "test/csv.test.ts": T + "import { parseLine } from \"../src/csv\";\ntest(\"quoted comma\", () => expect(parseLine('a,\"b,c\",d')).toEqual([\"a\", \"b,c\", \"d\"]));\n",
    },
    checks: [
      { cmd: "bun test" },
      js('import {parseLine} from "./src/csv"; const q=String.fromCharCode(34); const r=parseLine(q+"x"+q+q+"y"+q+",,z"); if (JSON.stringify(r)!==JSON.stringify(["x"+q+"y","","z"])) process.exit(1)'),
      { file: "test/csv.test.ts", contains: 'toEqual(["a", "b,c", "d"])' },
    ],
    budget: { steps: 12, tokens: 80_000 }, tags: ["neutral"],
  },
];
