/** Pictures of a conversation: kept next to the brain, and drawn in the terminal. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import type { Ctx } from "./config";
import { imageType } from "./providers";

const KEEP = 500;
export const PICTURE = /^[a-f0-9]{24}\.(png|jpeg|gif|webp)$/;
const folder = (ctx: Ctx) => join(ctx.dir, "pictures");

/** Returns the name it is kept under. The same picture is kept once; the oldest go when there are very many. */
export function savePicture(ctx: Ctx, b64: string): string {
  const dir = folder(ctx), bytes = Buffer.from(b64, "base64"), name = `${new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 24)}.${imageType(b64).slice(6)}`;
  if (existsSync(join(dir, name))) return name;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes, { mode: 0o600 });
  const all = readdirSync(dir).filter((f) => PICTURE.test(f));
  if (all.length > KEEP) for (const [f] of all.map((f) => [f, statSync(join(dir, f)).mtimeMs] as const).sort((a, b) => a[1] - b[1]).slice(0, all.length - KEEP)) rmSync(join(dir, f), { force: true });
  return name;
}
export function readPicture(ctx: Ctx, name: string): Buffer | null {
  const f = join(folder(ctx), name);
  return PICTURE.test(name) && existsSync(f) ? readFileSync(f) : null;
}

export interface Pixels { w: number; h: number; at(x: number, y: number): [number, number, number] }
/** The usual PNGs: 8 bits per channel, not interlaced. Null for anything else. */
export function decodePng(b: Buffer): Pixels | null {
  try {
    if (b.readUInt32BE(0) !== 0x89504e47) return null;
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20), type = b[25], n = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as any)[type];
    if (b[24] !== 8 || b[28] || !n || !w || !h || w * h > 40_000_000) return null;
    let palette: Uint8Array = Buffer.alloc(0), clear: Uint8Array = Buffer.alloc(0);
    const data: Buffer[] = [];
    for (let i = 8; i + 8 <= b.length; ) {
      const len = b.readUInt32BE(i), kind = b.toString("latin1", i + 4, i + 8), body = b.subarray(i + 8, i + 8 + len);
      if (kind === "PLTE") palette = body; else if (kind === "tRNS") clear = body; else if (kind === "IDAT") data.push(body); else if (kind === "IEND") break;
      i += len + 12;
    }
    const line = w * n, raw = inflateSync(Buffer.concat(data), { maxOutputLength: (line + 1) * h }), px = Buffer.alloc(line * h);
    for (let y = 0; y < h; y++) {
      const f = raw[y * (line + 1)], from = y * (line + 1) + 1, to = y * line;
      for (let x = 0; x < line; x++) {
        const a = x >= n ? px[to + x - n] : 0, up = y ? px[to + x - line] : 0, c = x >= n && y ? px[to + x - line - n] : 0;
        let add = 0;
        if (f === 1) add = a; else if (f === 2) add = up; else if (f === 3) add = (a + up) >> 1;
        else if (f === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); add = pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
        px[to + x] = raw[from + x] + add;
      }
    }
    return { w, h, at(x, y) {
      const i = (y * w + x) * n; let r: number, g: number, bl: number, al = 255;
      if (type === 3) { const p = px[i] * 3; r = palette[p]; g = palette[p + 1]; bl = palette[p + 2]; al = clear[px[i]] ?? 255; }
      else if (n < 3) { r = g = bl = px[i]; if (n === 2) al = px[i + 1]; }
      else { r = px[i]; g = px[i + 1]; bl = px[i + 2]; if (n === 4) al = px[i + 3]; }
      const on = (v: number) => Math.round((v * al + 255 * (255 - al)) / 255); // see-through parts look white
      return [on(r), on(g), on(bl)];
    } };
  } catch { return null; }
}

/** Another program of the system turns other formats into a small PNG. */
function toPng(bytes: Buffer, ext: string): Buffer | null {
  const dir = mkdtempSync(join(tmpdir(), "meelin-pic-")), from = join(dir, `a.${ext}`), to = join(dir, "b.png"), q = (s: string) => s.replaceAll("'", "''");
  try {
    writeFileSync(from, bytes, { mode: 0o600 });
    const magick = Bun.which("magick") ?? (process.platform === "linux" ? Bun.which("convert") : null);
    const cmd = process.platform === "darwin" ? ["sips", "-s", "format", "png", "-Z", "1000", from, "--out", to]
      : process.platform === "win32" ? ["powershell", "-NoProfile", "-NonInteractive", "-Command", `Add-Type -AssemblyName System.Drawing; $i=[System.Drawing.Image]::FromFile('${q(from)}'); $b=New-Object System.Drawing.Bitmap $i; $b.Save('${q(to)}',[System.Drawing.Imaging.ImageFormat]::Png); $i.Dispose(); $b.Dispose()`]
      : magick ? [magick, `${from}[0]`, "-resize", "1000x1000>", "-depth", "8", `PNG32:${to}`] : null;
    if (!cmd) return null;
    Bun.spawnSync(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5000 });
    return existsSync(to) ? readFileSync(to) : null;
  } catch { return null; } finally { rmSync(dir, { recursive: true, force: true }); }
}

type Env = Record<string, string | undefined>;
export type Way = "kitty" | "iterm" | "sixel" | "blocks";
let sixel = false;
/** Which way of drawing the terminal knows. Inside tmux only characters get through, and sixels if tmux says so. */
export function drawsWith(env: Env, knowsSixel = sixel): Way {
  if (/^(kitty|iterm|sixel|blocks)$/.test(env.MEELIN_PICTURES ?? "")) return env.MEELIN_PICTURES as Way;
  if (!env.TMUX && !env.STY) {
    if (env.KITTY_WINDOW_ID || /kitty|ghostty/i.test(`${env.TERM} ${env.TERM_PROGRAM}`)) return "kitty";
    if (/^(iTerm\.app|WezTerm)$/.test(env.TERM_PROGRAM ?? "")) return "iterm";
  }
  return knowsSixel ? "sixel" : "blocks";
}
/** Asks the terminal what it can do: every terminal answers this question, and a 4 in the list means sixel pictures. */
export async function askTerminal(input: NodeJS.ReadStream, output: NodeJS.WriteStream, ms = 150): Promise<void> {
  if (!input.isTTY || !output.isTTY || process.env.NO_COLOR || drawsWith(process.env, false) !== "blocks") return;
  let got = "";
  const raw = input.isRaw;
  await new Promise<void>((done) => {
    const end = () => { clearTimeout(timer); input.off("data", on); done(); };
    const on = (b: Buffer | string) => { got += b.toString(); if (/\x1b\[\?[\d;]*c/.test(got)) end(); };
    const timer = setTimeout(end, ms);
    input.setRawMode(true); input.on("data", on); input.resume(); output.write("\x1b[c");
  });
  input.pause(); input.setRawMode(raw);
  sixel = readAnswer(got).sixel;
  const typed = readAnswer(got).rest;
  if (typed) input.unshift(Buffer.from(typed)); // keys pressed meanwhile
}
export function readAnswer(s: string): { sixel: boolean; rest: string } {
  const m = s.match(/\x1b\[\?([\d;]*)c/);
  return { sixel: !!m && m[1].split(";").slice(1).includes("4"), rest: m ? s.replace(m[0], "") : s };
}

/** The picture made `w` × `h` large: each new point is the average of what it covers. */
function scale(px: Pixels, w: number, h: number): Uint8Array {
  const out = new Uint8Array(w * h * 3);
  for (let y = 0, o = 0; y < h; y++) {
    const y0 = Math.min(px.h - 1, Math.floor((y * px.h) / h)), y1 = Math.max(y0 + 1, Math.min(px.h, Math.floor(((y + 1) * px.h) / h))), sy = Math.max(1, (y1 - y0) >> 2);
    for (let x = 0; x < w; x++) {
      const x0 = Math.min(px.w - 1, Math.floor((x * px.w) / w)), x1 = Math.max(x0 + 1, Math.min(px.w, Math.floor(((x + 1) * px.w) / w))), sx = Math.max(1, (x1 - x0) >> 2);
      let r = 0, g = 0, b = 0, n = 0;
      for (let j = y0; j < y1; j += sy) for (let i = x0; i < x1; i += sx) { const p = px.at(i, j); r += p[0]; g += p[1]; b += p[2]; n++; }
      out[o++] = r / n; out[o++] = g / n; out[o++] = b / n;
    }
  }
  return out;
}

/** Shapes every terminal font has, as 8 × 8 dots: [character, is this dot filled]. */
const SHAPES: { ch: string; dots: Uint8Array; n: number }[] = (() => {
  const l: [string, (x: number, y: number) => boolean][] = [];
  [..." ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█"].forEach((ch, i) => { if (i && i < 8) l.push([ch, (x, y) => !!((i >> ((x > 3 ? 1 : 0) + (y > 3 ? 2 : 0))) & 1)]); }); // the other half is the same with the two colors swapped
  [..."▁▂▃▅▆▇"].forEach((ch, i) => l.push([ch, (_, y) => y >= 7 - i - (i > 2 ? 1 : 0)]));
  [..."▏▎▍▋▊▉"].forEach((ch, i) => l.push([ch, (x) => x <= i + (i > 2 ? 1 : 0)]));
  const mid = (v: number) => v === 3 || v === 4;
  l.push(["─", (_, y) => y === 4], ["━", (_, y) => mid(y)], ["│", (x) => mid(x)], ["┌", (x, y) => (y === 4 && x > 2) || (mid(x) && y > 3)], ["┐", (x, y) => (y === 4 && x < 5) || (mid(x) && y > 3)], ["└", (x, y) => (y === 4 && x > 2) || (mid(x) && y < 5)], ["┘", (x, y) => (y === 4 && x < 5) || (mid(x) && y < 5)],
    ["├", (x, y) => mid(x) || (y === 4 && x > 2)], ["┤", (x, y) => mid(x) || (y === 4 && x < 5)], ["┬", (x, y) => y === 4 || (mid(x) && y > 3)], ["┴", (x, y) => y === 4 || (mid(x) && y < 5)], ["┼", (x, y) => y === 4 || mid(x)], ["╱", (x, y) => Math.abs(x + y - 7) < 1], ["╲", (x, y) => Math.abs(x - y) < 1]);
  return l.map(([ch, f]) => { const dots = Uint8Array.from({ length: 64 }, (_, i) => +f(i % 8, i >> 3)); return { ch, dots, n: dots.reduce((a, b) => a + b, 0) }; });
})();

/** Each character gets the shape and the two colors that come closest to its part of the picture. */
function drawBlocks(px: Pixels, w: number, h: number, full: boolean): string {
  const rows = Math.ceil(h / 2), W = w * 8, img = scale(px, W, rows * 8), out: string[] = [], cell = new Uint8Array(192);
  const color = (r: number, g: number, b: number) => {
    if (full) return `2;${r};${g};${b}`;
    if (Math.max(r, g, b) - Math.min(r, g, b) < 12) return `5;${r > 246 ? 231 : r < 4 ? 16 : 232 + Math.max(0, Math.min(23, Math.round((r - 8) / 10)))}`;
    const six = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.min(5, Math.floor((v - 35) / 40)));
    return `5;${16 + 36 * six(r) + 6 * six(g) + six(b)}`;
  };
  for (let y = 0; y < rows; y++) {
    let s = "", was = "";
    for (let x = 0; x < w; x++) {
      let tr = 0, tg = 0, tb = 0, lo = 999, hi = 0;
      for (let j = 0, o = 0; j < 8; j++) for (let i = 0, p = ((y * 8 + j) * W + x * 8) * 3; i < 8; i++) {
        const r = (cell[o++] = img[p++]), g = (cell[o++] = img[p++]), b = (cell[o++] = img[p++]), l = (r * 3 + g * 6 + b) / 10;
        tr += r; tg += g; tb += b; if (l < lo) lo = l; if (l > hi) hi = l;
      }
      let ch = " ", style = "";
      if (hi - lo >= 6) {
        // The squared error is smallest where the squared sums of both groups, each over its size, are largest.
        let best = (tr * tr + tg * tg + tb * tb) / 64 + 1, pick: number[] | null = null;
        for (const sh of SHAPES) {
          let r = 0, g = 0, b = 0;
          for (let i = 0, o = 0; i < 64; i++, o += 3) if (sh.dots[i]) { r += cell[o]; g += cell[o + 1]; b += cell[o + 2]; }
          const m = 64 - sh.n, R = tr - r, G = tg - g, B = tb - b, v = (r * r + g * g + b * b) / sh.n + (R * R + G * G + B * B) / m;
          if (v > best) { best = v; ch = sh.ch; pick = [r / sh.n, g / sh.n, b / sh.n, R / m, G / m, B / m].map(Math.round); }
        }
        if (pick) style = `\x1b[38;${color(pick[0], pick[1], pick[2])};48;${color(pick[3], pick[4], pick[5])}m`;
      }
      if (ch === " ") style = `\x1b[48;${color(Math.round(tr / 64), Math.round(tg / 64), Math.round(tb / 64))}m`;
      s += (style === was ? "" : style) + ch; was = style;
    }
    out.push(`${s}\x1b[0m`);
  }
  return out.join("\n");
}

/** Sixels: strips of six lines, one pass per color, with the 255 most used colors of the picture. */
function drawSixel(px: Pixels, w: number, h: number): string {
  const img = scale(px, w, h), key = (o: number) => ((img[o] >> 3) << 10) | ((img[o + 1] >> 3) << 5) | (img[o + 2] >> 3), count = new Map<number, number>();
  for (let o = 0; o < img.length; o += 3) { const k = key(o); count.set(k, (count.get(k) ?? 0) + 1); }
  const rgb = (k: number) => [(k >> 10) & 31, (k >> 5) & 31, k & 31], top = [...count].sort((a, b) => b[1] - a[1]).slice(0, 255).map(([k]) => rgb(k)), near = new Map<number, number>();
  const find = (k: number) => {
    let n = near.get(k); if (n !== undefined) return n;
    const [r, g, b] = rgb(k); let best = 1e9; n = 0;
    top.forEach((t, i) => { const d = (t[0] - r) ** 2 * 3 + (t[1] - g) ** 2 * 6 + (t[2] - b) ** 2; if (d < best) { best = d; n = i; } });
    near.set(k, n); return n;
  };
  let s = `\x1bP0;1;0q"1;1;${w};${h}${top.map((t, i) => `#${i};2;${t.map((v) => Math.round((v / 31) * 100)).join(";")}`).join("")}`;
  for (let y = 0; y < h; y += 6) {
    if (y) s += "-";
    const lines = new Map<number, Uint8Array>();
    for (let j = 0; j < 6 && y + j < h; j++) for (let x = 0; x < w; x++) { const c = find(key(((y + j) * w + x) * 3)); let l = lines.get(c); if (!l) lines.set(c, (l = new Uint8Array(w))); l[x] |= 1 << j; }
    s += [...lines].map(([c, l]) => { let t = `#${c}`; for (let x = 0; x < w; ) { let n = 1; while (x + n < w && l[x + n] === l[x]) n++; const ch = String.fromCharCode(63 + l[x]); t += n > 3 ? `!${n}${ch}` : ch.repeat(n); x += n; } return t; }).join("$");
  }
  return `${s}\x1b\\`;
}

/** The picture as text for the terminal, at most `cols` wide and `rows` high; null when it cannot be drawn. */
export function drawPicture(b64: string, env: Env = process.env, cols = 78, rows = 24): string | null {
  const how = drawsWith(env), bytes = Buffer.from(b64, "base64"), type = imageType(b64).slice(6);
  let png = type === "png" ? bytes : toPng(bytes, type), px = png && decodePng(png);
  if (!px && type === "png") px = (png = toPng(bytes, type)) && decodePng(png);
  if (!png || !px) return how === "iterm" ? iterm(b64, cols, rows) : null;
  // A character is about twice as high as it is wide. Real pictures are not made larger than they are; drawn ones need the room.
  const own = how === "blocks" ? px.w / 2 : px.w / 8;
  const w = Math.max(1, Math.round(Math.min(cols, (rows * 2 * px.w) / px.h, own))), h = Math.max(1, Math.round((w * px.h) / px.w));
  if (how === "iterm") return iterm(b64, w, Math.ceil(h / 2));
  if (how === "kitty") {
    const parts = png.toString("base64").match(/.{1,4096}/g) ?? [];
    return parts.map((p, i) => `\x1b_G${i ? "" : `a=T,f=100,q=2,c=${w},r=${Math.ceil(h / 2)},`}m=${i < parts.length - 1 ? 1 : 0};${p}\x1b\\`).join("");
  }
  if (how === "sixel") return drawSixel(px, Math.min(px.w, w * 8), Math.max(1, Math.round((Math.min(px.w, w * 8) * px.h) / px.w)));
  return drawBlocks(px, w, h, /truecolor|24bit/i.test(env.COLORTERM ?? ""));
}
const iterm = (b64: string, w: number, h: number) => `\x1b]1337;File=inline=1;size=${Buffer.byteLength(b64, "base64")};width=${w};height=${h};preserveAspectRatio=1:${b64}\x07`;

/** "640 × 400 PNG, 12 KB" */
export function aboutPicture(b64: string): string {
  const b = Buffer.from(b64, "base64"), type = imageType(b64).slice(6), kb = Math.max(1, Math.round(b.length / 1024));
  return `${type === "png" && b.length > 24 ? `${b.readUInt32BE(16)} × ${b.readUInt32BE(20)} ` : ""}${type.toUpperCase()}, ${kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`}`;
}

/** In the picture viewer of the system. */
export function openPicture(ctx: Ctx, name: string): string {
  const file = join(folder(ctx), name), cmd = process.platform === "darwin" ? ["open", file] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", file] : ["xdg-open", file];
  Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  return file;
}
