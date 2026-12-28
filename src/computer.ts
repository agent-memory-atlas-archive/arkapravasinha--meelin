/**
 * Computer control (opt-in: config.computer.enabled). Native OS tooling, zero extra installs on macOS/Windows:
 *   macOS:   screencapture + sips, CoreGraphics events via JXA (osascript -l JavaScript), System Events for keys/windows
 *   Windows: PowerShell + System.Drawing / System.Windows.Forms + user32 (SetCursorPos, mouse_event, SendKeys)
 *   Linux:   grim|scrot + xdotool (X11) / ydotool (Wayland), xclip|wl-clipboard
 *
 * Coordinates: the model always works in the pixel space of the LAST screenshot it saw. We record the screenshot
 * size and the real screen size (in OS points) and map every coordinate, so Retina/HiDPI and downscaling are invisible.
 *
 * Safety: off by default; every mutating action matches permissions.ask "computer_*"; app allow-list; typing refuses
 * secret-looking text; clipboard reads ask too (clipboards often hold passwords); actions are audited like any tool.
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import type { Tool } from "./tools";

const OS = platform();
const obj = (props: Record<string, any>, required: string[] = []) => ({ type: "object", properties: props, required });
const MAX_EDGE = 1440;

function run(argv: string[], input?: string) {
  const r = Bun.spawnSync(argv, { stdin: input != null ? new TextEncoder().encode(input) : undefined });
  if (r.exitCode !== 0) throw new Error(`${argv[0]} failed: ${r.stderr.toString().slice(0, 400) || r.stdout.toString().slice(0, 200)}`);
  return r.stdout.toString();
}
const osa = (script: string) => run(["osascript", "-e", script]);
const jxa = (script: string) => run(["osascript", "-l", "JavaScript", "-e", script]);

// ---------------------------------------------------------------- Windows: one PowerShell prelude
const PS_PRELUDE = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class U32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint dx,uint dy,int d,UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);
}
"@
[void][U32]::SetProcessDPIAware()
`;
function ps(body: string) {
  const exe = Bun.which("pwsh") ?? Bun.which("powershell") ?? "powershell";
  return run([exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"], PS_PRELUDE + body);
}
const psStr = (s: string) => `'${s.replace(/'/g, "''")}'`;

// ---------------------------------------------------------------- screen geometry + coordinate mapping
interface Geo { w: number; h: number } // screen size in OS input units (points on mac, physical px on win with DPI-aware)
let shot = { w: 0, h: 0 }; // size of the last screenshot the model saw

export function screenSize(): Geo {
  if (OS === "darwin") {
    const out = jxa(`ObjC.import('AppKit'); var f=$.NSScreen.mainScreen.frame; JSON.stringify({w:f.size.width,h:f.size.height})`);
    return JSON.parse(out);
  }
  if (OS === "win32") return JSON.parse(ps(`$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; "{""w"":$($b.Width),""h"":$($b.Height)}"`));
  const g = run(["xdotool", "getdisplaygeometry"]).trim().split(/\s+/).map(Number);
  return { w: g[0], h: g[1] };
}

/** Map a point from the last screenshot's pixel space to OS input coordinates. Exported for tests. */
export function mapPoint(x: number, y: number, s = shot, screen?: Geo): [number, number] {
  if (!s.w || !s.h) return [Math.round(x), Math.round(y)];
  const g = screen ?? screenSize();
  return [Math.round((x * g.w) / s.w), Math.round((y * g.h) / s.h)];
}

export function screenshotPng(region?: { x: number; y: number; w: number; h: number }): { b64: string; w: number; h: number } {
  const dir = mkdtempSync(join(tmpdir(), "meelin-shot-"));
  const file = join(dir, "s.png");
  try {
    if (OS === "darwin") {
      run(["screencapture", "-x", "-C", ...(region ? ["-R", `${region.x},${region.y},${region.w},${region.h}`] : []), file]);
      run(["sips", "-Z", String(MAX_EDGE), file]);
      const info = run(["sips", "-g", "pixelWidth", "-g", "pixelHeight", file]);
      const w = +(info.match(/pixelWidth: (\d+)/)?.[1] ?? 0), h = +(info.match(/pixelHeight: (\d+)/)?.[1] ?? 0);
      return { b64: readFileSync(file).toString("base64"), w, h };
    }
    if (OS === "win32") {
      const out = ps(`$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$src=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($src); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size)
$s=[Math]::Min(1.0, ${MAX_EDGE}/[Math]::Max($b.Width,$b.Height)); $w=[int]($b.Width*$s); $h=[int]($b.Height*$s)
$dst=New-Object System.Drawing.Bitmap $w,$h; $g2=[System.Drawing.Graphics]::FromImage($dst); $g2.InterpolationMode='HighQualityBicubic'; $g2.DrawImage($src,0,0,$w,$h)
$dst.Save(${psStr(file)},[System.Drawing.Imaging.ImageFormat]::Png); "$w $h"`).trim().split(/\s+/).map(Number);
      return { b64: readFileSync(file).toString("base64"), w: out[0], h: out[1] };
    }
    if (Bun.which("grim")) run(["grim", file]); else if (Bun.which("scrot")) run(["scrot", "-o", file]); else throw new Error("install grim (Wayland) or scrot (X11)");
    const g = screenSize();
    return { b64: readFileSync(file).toString("base64"), w: g.w, h: g.h };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- mouse
type Btn = "left" | "right" | "middle";
function macMouse(kind: "move" | "down" | "up" | "drag", x: number, y: number, btn: Btn = "left", clicks = 1) {
  const t = { left: ["kCGEventLeftMouseDown", "kCGEventLeftMouseUp", "kCGEventLeftMouseDragged", 0], right: ["kCGEventRightMouseDown", "kCGEventRightMouseUp", "kCGEventRightMouseDragged", 1], middle: ["kCGEventOtherMouseDown", "kCGEventOtherMouseUp", "kCGEventOtherMouseDragged", 2] }[btn];
  const ev = kind === "move" ? "kCGEventMouseMoved" : kind === "down" ? t[0] : kind === "up" ? t[1] : t[2];
  jxa(`ObjC.import('CoreGraphics'); var e=$.CGEventCreateMouseEvent(null,$.${ev},{x:${x},y:${y}},${t[3]}); $.CGEventSetIntegerValueField(e,$.kCGMouseEventClickState,${clicks}); $.CGEventPost($.kCGHIDEventTap,e); ''`);
}
function winMouse(x: number, y: number, flags: number[] = []) {
  ps(`[void][U32]::SetCursorPos(${x},${y}); Start-Sleep -Milliseconds 30; ${flags.map((f) => `[U32]::mouse_event(${f},0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 20;`).join(" ")}`);
}
const WIN_FLAGS: Record<Btn, [number, number]> = { left: [0x02, 0x04], right: [0x08, 0x10], middle: [0x20, 0x40] };

export function mouseMove(x: number, y: number) {
  if (OS === "darwin") macMouse("move", x, y); else if (OS === "win32") winMouse(x, y); else run(["xdotool", "mousemove", String(x), String(y)]);
}
export function mouseClick(x: number, y: number, btn: Btn = "left", count = 1) {
  if (OS === "darwin") { macMouse("move", x, y); for (let i = 1; i <= count; i++) { macMouse("down", x, y, btn, i); macMouse("up", x, y, btn, i); } }
  else if (OS === "win32") { const [d, u] = WIN_FLAGS[btn]; winMouse(x, y, Array.from({ length: count }, () => [d, u]).flat()); }
  else run(["xdotool", "mousemove", String(x), String(y), "click", "--repeat", String(count), { left: "1", middle: "2", right: "3" }[btn]]);
}
export function mouseDrag(x1: number, y1: number, x2: number, y2: number) {
  if (OS === "darwin") {
    macMouse("move", x1, y1); macMouse("down", x1, y1);
    for (let i = 1; i <= 12; i++) macMouse("drag", Math.round(x1 + ((x2 - x1) * i) / 12), Math.round(y1 + ((y2 - y1) * i) / 12));
    macMouse("up", x2, y2);
  } else if (OS === "win32") ps(`[void][U32]::SetCursorPos(${x1},${y1}); [U32]::mouse_event(2,0,0,0,[UIntPtr]::Zero); 1..12|%{ [void][U32]::SetCursorPos([int](${x1}+(${x2 - x1})*$_/12),[int](${y1}+(${y2 - y1})*$_/12)); Start-Sleep -Milliseconds 15 }; [U32]::mouse_event(4,0,0,0,[UIntPtr]::Zero)`);
  else run(["xdotool", "mousemove", String(x1), String(y1), "mousedown", "1", "mousemove", String(x2), String(y2), "mouseup", "1"]);
}
export function scroll(dir: "up" | "down" | "left" | "right", amount: number, at?: [number, number]) {
  if (at) mouseMove(at[0], at[1]);
  const n = Math.max(1, Math.min(30, Math.round(amount)));
  if (OS === "darwin") {
    // Arrow/page keys are reliable on every mac without extra permissions beyond Accessibility.
    const code = { up: 126, down: 125, left: 123, right: 124 }[dir];
    osa(`tell application "System Events" to repeat ${n} times\nkey code ${code}\nend repeat`);
  } else if (OS === "win32") {
    const delta = (dir === "up" || dir === "left" ? 120 : -120) * n;
    ps(`[U32]::mouse_event(${dir === "up" || dir === "down" ? "0x0800" : "0x01000"},0,0,${delta},[UIntPtr]::Zero)`);
  } else run(["xdotool", "click", "--repeat", String(n), { up: "4", down: "5", left: "6", right: "7" }[dir]]);
}

// ---------------------------------------------------------------- keyboard
const MAC_KEYS: Record<string, number> = { return: 36, enter: 36, tab: 48, space: 49, delete: 51, backspace: 51, escape: 53, esc: 53, left: 123, right: 124, down: 125, up: 126, home: 115, end: 119, pageup: 116, pagedown: 121, forwarddelete: 117, f1: 122, f2: 120, f3: 99, f4: 118, f5: 96 };
const WIN_KEYS: Record<string, string> = { return: "{ENTER}", enter: "{ENTER}", tab: "{TAB}", space: " ", delete: "{DEL}", backspace: "{BACKSPACE}", escape: "{ESC}", esc: "{ESC}", left: "{LEFT}", right: "{RIGHT}", up: "{UP}", down: "{DOWN}", home: "{HOME}", end: "{END}", pageup: "{PGUP}", pagedown: "{PGDN}", f1: "{F1}", f2: "{F2}", f5: "{F5}" };
const sendKeysEscape = (s: string) => s.replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`);

export function typeText(text: string) {
  if (OS === "darwin") osa(`tell application "System Events" to keystroke ${JSON.stringify(text)}`);
  else if (OS === "win32") ps(`[System.Windows.Forms.SendKeys]::SendWait(${psStr(sendKeysEscape(text))})`);
  else run(["xdotool", "type", "--delay", "8", text]);
}
export function pressKey(combo: string) {
  const parts = combo.toLowerCase().replace(/\s/g, "").split("+");
  const key = parts.pop()!;
  if (OS === "darwin") {
    const mods = parts.map((m) => ({ cmd: "command down", command: "command down", meta: "command down", ctrl: "control down", control: "control down", alt: "option down", option: "option down", shift: "shift down" } as any)[m]).filter(Boolean);
    const using = mods.length ? ` using {${mods.join(", ")}}` : "";
    osa(MAC_KEYS[key] != null ? `tell application "System Events" to key code ${MAC_KEYS[key]}${using}` : `tell application "System Events" to keystroke ${JSON.stringify(key)}${using}`);
  } else if (OS === "win32") {
    const mod = parts.map((m) => ({ ctrl: "^", control: "^", cmd: "^", alt: "%", shift: "+" } as any)[m] ?? "").join("");
    ps(`[System.Windows.Forms.SendKeys]::SendWait(${psStr(mod + (WIN_KEYS[key] ?? sendKeysEscape(key)))})`);
  } else run(["xdotool", "key", combo.replace(/cmd/gi, "super")]);
}

// ---------------------------------------------------------------- apps, windows, clipboard, urls
export function openApp(app: string) {
  if (OS === "darwin") run(["open", "-a", app]);
  else if (OS === "win32") ps(`Start-Process ${psStr(app)}`);
  else run(["sh", "-c", `nohup ${JSON.stringify(app)} >/dev/null 2>&1 &`]);
}
export function openUrl(url: string) {
  if (!/^https?:\/\//i.test(url)) throw new Error("only http(s) URLs");
  if (OS === "darwin") run(["open", url]); else if (OS === "win32") ps(`Start-Process ${psStr(url)}`); else run(["xdg-open", url]);
}
export function listWindows(): { app: string; title: string }[] {
  if (OS === "darwin") {
    const out = osa(`set out to ""\ntell application "System Events"\nrepeat with p in (every process whose background only is false)\nrepeat with w in (every window of p)\nset out to out & (name of p) & tab & (name of w) & linefeed\nend repeat\nend repeat\nend tell\nreturn out`);
    return out.split("\n").filter(Boolean).map((l) => { const [app, title] = l.split("\t"); return { app, title: title ?? "" }; });
  }
  if (OS === "win32") return JSON.parse(ps(`@(Get-Process | ?{ $_.MainWindowTitle } | %{ @{ app=$_.ProcessName; title=$_.MainWindowTitle } }) | ConvertTo-Json -Compress`) || "[]");
  return run(["sh", "-c", "wmctrl -l 2>/dev/null || xdotool search --onlyvisible --name . getwindowname %@"]).split("\n").filter(Boolean).map((t) => ({ app: "", title: t }));
}
export function focusWindow(app: string, title?: string) {
  if (OS === "darwin") {
    osa(`tell application ${JSON.stringify(app)} to activate`);
    if (title) osa(`tell application "System Events" to tell process ${JSON.stringify(app)} to perform action "AXRaise" of (first window whose name contains ${JSON.stringify(title)})`);
  } else if (OS === "win32") ps(`$p=Get-Process | ?{ $_.MainWindowTitle -and ($_.ProcessName -like ${psStr(app)} -or $_.MainWindowTitle -like ${psStr(`*${title ?? app}*`)}) } | select -First 1; if(!$p){throw 'no such window'}; [void][U32]::ShowWindow($p.MainWindowHandle,9); [void][U32]::SetForegroundWindow($p.MainWindowHandle)`);
  else run(["xdotool", "search", "--name", title ?? app, "windowactivate"]);
}
export function clipboardRead(): string {
  if (OS === "darwin") return run(["pbpaste"]);
  if (OS === "win32") return ps(`Get-Clipboard -Raw`);
  return Bun.which("wl-paste") ? run(["wl-paste", "-n"]) : run(["xclip", "-selection", "clipboard", "-o"]);
}
export function clipboardWrite(text: string) {
  if (OS === "darwin") run(["pbcopy"], text);
  else if (OS === "win32") ps(`Set-Clipboard -Value ${psStr(text)}`);
  else if (Bun.which("wl-copy")) run(["wl-copy"], text); else run(["xclip", "-selection", "clipboard"], text);
}

const SECRETISH = /password|passwd|secret|api[_ -]?key|token|bearer|sk-[a-z0-9]{8}|ghp_|AKIA[0-9A-Z]{8}/i;

// ---------------------------------------------------------------- tools
export function computerTools(allowApps: string[]): Tool[] {
  const tags = ["computer", "desktop", "gui", "screen", "mouse", "keyboard", "app", "window", "click"];
  const P = (a: any): [number, number] => mapPoint(a.x, a.y);
  const allowed = (app: string) => { if (allowApps.length && !allowApps.some((x) => x.toLowerCase() === String(app).toLowerCase())) throw new Error(`App not in computer.allowApps: ${app}`); };
  const coords = { x: { type: "number", description: "x in the last screenshot's pixels" }, y: { type: "number", description: "y in the last screenshot's pixels" } };
  const t = (name: string, description: string, params: any, caps: Tool["caps"], run: (a: any) => Promise<string> | string): Tool => ({ caps, tags, spec: { name, description, parameters: params }, run: async (a) => run(a) });
  return [
    t("computer_screenshot", "Screenshot the screen (or a region). Always take one before clicking: coordinates for other computer_* tools are in THIS image's pixels.", obj({ x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } }), ["read"], (a) => {
      const s = screenshotPng(a.w && a.h ? a : undefined);
      if (!a.w) shot = { w: s.w, h: s.h };
      return `Screenshot ${s.w}×${s.h}px.\n[[image:${s.b64}]]`;
    }),
    t("computer_click", "Click at a point. button: left|right|middle; clicks: 1 or 2 (double-click).", obj({ ...coords, button: { type: "string", enum: ["left", "right", "middle"] }, clicks: { type: "integer" } }, ["x", "y"]), ["exec"], (a) => { const [x, y] = P(a); mouseClick(x, y, a.button ?? "left", Math.min(3, a.clicks ?? 1)); return `clicked ${a.button ?? "left"}×${a.clicks ?? 1} at (${a.x},${a.y})`; }),
    t("computer_move", "Move the mouse (hover) without clicking.", obj(coords, ["x", "y"]), ["exec"], (a) => { const [x, y] = P(a); mouseMove(x, y); return `moved to (${a.x},${a.y})`; }),
    t("computer_drag", "Drag from one point to another (sliders, selections, moving items).", obj({ x: { type: "number" }, y: { type: "number" }, to_x: { type: "number" }, to_y: { type: "number" } }, ["x", "y", "to_x", "to_y"]), ["exec"], (a) => { const [x1, y1] = P(a); const [x2, y2] = mapPoint(a.to_x, a.to_y); mouseDrag(x1, y1, x2, y2); return "dragged"; }),
    t("computer_scroll", "Scroll up/down/left/right, optionally over a point.", obj({ direction: { type: "string", enum: ["up", "down", "left", "right"] }, amount: { type: "integer", description: "notches, default 3" }, x: { type: "number" }, y: { type: "number" } }, ["direction"]), ["exec"], (a) => { scroll(a.direction, a.amount ?? 3, a.x != null ? P(a) : undefined); return `scrolled ${a.direction}`; }),
    t("computer_type", "Type text into the focused field. Never type passwords or secrets.", obj({ text: { type: "string" } }, ["text"]), ["exec"], (a) => { if (SECRETISH.test(a.text)) throw new Error("Refused: looks like a secret"); typeText(a.text); return `typed ${a.text.length} chars`; }),
    t("computer_key", "Press a key or combo: 'return', 'cmd+s', 'ctrl+shift+t', 'pagedown'. On Windows cmd maps to ctrl.", obj({ keys: { type: "string" } }, ["keys"]), ["exec"], (a) => { pressKey(a.keys); return `pressed ${a.keys}`; }),
    t("computer_open_app", `Open or focus an application${allowApps.length ? ` (allowed: ${allowApps.join(", ")})` : ""}.`, obj({ app: { type: "string" } }, ["app"]), ["exec"], (a) => { allowed(a.app); openApp(a.app); return `opened ${a.app}`; }),
    t("computer_open_url", "Open an http(s) URL in the default browser.", obj({ url: { type: "string" } }, ["url"]), ["exec"], (a) => { openUrl(a.url); return `opened ${a.url}`; }),
    t("computer_windows", "List open windows (app and title).", obj({}), ["read"], () => listWindows().map((w) => `${w.app}\t${w.title}`).join("\n") || "no windows"),
    t("computer_focus_window", "Bring an app's window to the front (optionally matching a title).", obj({ app: { type: "string" }, title: { type: "string" } }, ["app"]), ["exec"], (a) => { allowed(a.app); focusWindow(a.app, a.title); return `focused ${a.app}`; }),
    t("computer_clipboard_read", "Read the clipboard as text.", obj({}), ["read"], () => { const c = clipboardRead(); return SECRETISH.test(c) ? "Refused: clipboard looks like it holds a secret." : c.slice(0, 20_000); }),
    t("computer_clipboard_write", "Put text on the clipboard (then paste with cmd/ctrl+v).", obj({ text: { type: "string" } }, ["text"]), ["exec"], (a) => { if (SECRETISH.test(a.text)) throw new Error("Refused: looks like a secret"); clipboardWrite(a.text); return "copied"; }),
    t("computer_screen_info", "Screen size, OS, and the last screenshot size (coordinate space).", obj({}), ["read"], () => JSON.stringify({ os: OS, screen: screenSize(), screenshot: shot })),
    t("computer_wait", "Wait for the UI to settle (max 10 s), then take a screenshot.", obj({ seconds: { type: "number" } }), ["read"], async (a) => { await Bun.sleep(Math.min(10, Math.max(0.1, a.seconds ?? 1)) * 1000); return "waited"; }),
  ];
}

export function computerDoctor(): { ok: boolean; notes: string[] } {
  const notes: string[] = [];
  if (OS === "darwin") notes.push("macOS: grant Accessibility + Screen Recording to your terminal (System Settings → Privacy & Security).");
  else if (OS === "win32") notes.push(Bun.which("pwsh") || Bun.which("powershell") ? "Windows: PowerShell found." : "Windows: PowerShell not found.");
  else for (const b of ["xdotool", "grim|scrot", "xclip|wl-copy"]) if (!b.split("|").some((x) => Bun.which(x))) notes.push(`Linux: install ${b}`);
  return { ok: !notes.some((n) => /not found|install/.test(n)), notes };
}
export { existsSync };
